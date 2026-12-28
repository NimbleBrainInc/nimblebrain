# 0082. The runtime decides and records every run, and a worker pool runs every turn

- Status: Accepted; amended by ADR-0086, ADR-0088
- Date: 2026-12-12
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0056](./0056-an-agent-runtime-executes-what-the-door-decided.md) (the native engine is no longer the default or the reference, and driving every run over ACP is no longer rejected), [ADR-0057](./0057-an-external-agent-runs-out-of-process-on-credentials-only-the-runtime-mints.md) (nimblebrain-agent is the engine, not a mirror of it), [ADR-0062](./0062-a-run-executes-on-the-default-runtime-only-when-it-can-hold-the-run.md) (the native runtime it routes to is removed once the worker holds every term)

## Context

A turn is two kinds of work. Deciding and recording it is stateful: the door
resolves the run (ADR-0056), the conversation log is its record, the tool router
is its only way to a tool, and the usage ledger prices it. Executing it is not:
every execution opens a fresh session from the history the door hands over, so
any worker can take any turn (ADR-0057).

The runtime is one process per installation. Its mutable state is files guarded by
in-process locks, so a second process on the same data loses writes and repeats
work (`src/api/AGENTS.md`, "Running more than one replica"). Bun runs an
installation's JavaScript on one thread. An engine inside the runtime shares that
thread with the API, every browser stream, and the routing of every tool call, so
the number of turns an installation runs at once is bounded by one core of one
process. Most of a turn is spent waiting on the model, but request shaping,
response parsing, in-turn compaction and token estimation run on that thread.

A worker pool does not share it. Workers hold nothing between turns, so the pool
grows by adding workers, and the loop's work leaves the runtime's thread. The
runtime stays on every turn's path: it still decides the run, serves each tool
call through the projection, records each event and streams each turn. A pool
therefore raises the runtime's ceiling without removing it. Removing it is the
work that lets the runtime itself run as more than one process, which this ADR
does not decide.

An ACP connection over HTTP is many requests, each of which can travel on a TCP
connection of its own, and only the worker that accepted the connection holds
it: another worker answers its requests 404. A pool behind one Service address
keeps them on that worker by client-IP affinity, which pins every connection
from one client to one worker. An installation is one runtime process, so all of
its turns land on one worker, and the rest of the pool takes connections only
while that worker rolls. For the same reason a worker that leaves the Service,
to drain or to shed load at its session cap, fails its own turns' next request
on a new TCP connection.

There are two engines. The native engine runs in the runtime, and
nimblebrain-agent mirrors it (ADR-0057). A mirror is kept in step by hand and
drifts: the two loops, their model layers and their model catalogs change on
their own, and behaviour that the parity tests compare differs between them. The
runtime's tests run the agent at a pinned commit, which need not be the release
an installation deploys, so a passing parity test does not show that the
deployed agent matches.

The native engine holds terms a worker does not yet hold. It checks each model
call against the run's spend accounts and clamps its output exactly, where the
gateway admits a run's calls against a grant and can be passed by the calls in
flight (ADR-0063; the gateway's charging per call is the proposed ADR in
pull request #2015). It estimates a call a cancel cut off, where a worker's
usage arrives only with its response.

Every model call of a hosted installation crosses its gateway, whichever runtime
or agent makes it, so the gateway is where a call's usage, duration and cost are
observed rather than reported. It counts a streamed call's usage as the stream
passes and records what it has counted when the stream ends or is dropped. A
provider reports a stream's output usage at or near the stream's end, and some
report all of its usage only there, so a call cut off before then is billed for
output that no layer between the agent and the provider sees. Its output can only be estimated, and the
gateway, which sees what was streamed, is the one place that holds every call to
estimate it from. An installation with no gateway has only its agent's report.

The contract between the runtime and an agent is layered. ACP's stable methods
are specified and versioned by ACP. Several the seam relies on are drafts: the
system prompt field, `providers/*`, MCP over ACP and the network transport. What
nimblebrain-agent takes and reports beyond ACP (its session options, its stop
reason, each model call's usage, the keys on its tool calls and reasoning, its
model error) is described in prose on each side, and the runtime restates its
types and checks their shape when it reads them.

An installation on one machine, a person's own or a self-hoster's, must run the
same shape with no cluster.

## Decision

**The runtime is the control plane, and a pool of agent workers is the execution
plane.** The runtime decides every run, holds its record, serves its tools through
the projection, and prices its usage. It does not run the loop.

**nimblebrain-agent is NimbleBrain's one engine.** Every installation runs its
turns on agent workers: a pool per installation when hosted, one worker beside the
runtime in the Compose file a release ships, and a worker the dev launcher starts
beside the runtime in development. The runtime never starts a worker (ADR-0056
stands). The in-process engine is removed once a worker holds every term it holds.

**A worker holds every term before the in-process engine is removed.** The
gateway charges each call against one count per run, whichever replica serves it,
so a budgeted run is held exactly on a worker. On an installation with a gateway,
the usage ledger takes the gateway's count of each call, which covers a call
whatever cut it off: the gateway estimates the output of a stream that ends
before its usage does. The worker caps the sessions it holds. Until then, the
door routes a run the worker cannot hold to the native runtime, as ADR-0062 has
it.

**The runtime routes each ACP connection to one worker it chooses.** The pool's
address resolves to each ready worker (a headless Service on Kubernetes). For a
new connection the runtime takes the worker it holds the fewest open connections
to, and sends every request of that connection to that worker's address for the
connection's whole life. A connection never moves. The runtime counts its own
connections rather than polling each worker's readiness: it is the pool's only
client, so its count is exact and costs no request. The worker decides whether
it takes a connection: one draining or at its cap refuses the first request and
the runtime tries the next, backing off and then failing the run `agent_busy`
only when every worker is at capacity. A draining worker leaves the resolved
set, while its connections keep reaching it by address until their turns end or
its drain runs out. The Service needs no client-IP affinity, readiness reflects
only draining, the worker contract gains nothing, and the per-connection
credential is checked as before.

**An agent's own report is the record only where there is no gateway.** On an
installation with no gateway, the ledger and the latency of each call come from
what the agent reports beside its usage.

**What the runtime and nimblebrain-agent exchange beyond ACP is a published,
versioned schema.** The agent publishes its session options and its turn report,
and the runtime validates what it sends and reads against them instead of
restating their types. A release pair names the schema version it speaks, so a
change to an ACP draft the seam relies on, or to the agent's own fields, is one
coordinated change.

**A release pairs the runtime with the agent it was tested with.** The release's
Compose file names that agent release, the runtime's tests pin it, and a hosted
installation deploys the pair.

**The model catalog belongs to the agent.** It is published from the agent's
repository as data. The engine reads it for how a model behaves: its limits, the
efforts it accepts, how its requests are shaped. The runtime reads it to price
usage, size runs and list models, and filters it to what an installation offers.
The door hands the engine the run's model with its limits, and an agent that no
host configures falls back to the catalog.

**A worker pool serves one installation.** No worker process holds the sessions
of two installations.

The runtime keeps the model calls it makes for a run outside `execute`, such as a
title and the fold between turns, on its own model client.

## Consequences

- An installation's turn capacity grows by adding workers, up to what one runtime
  process can route, record and stream. Past that, the runtime must run as more
  than one process, which needs a transactional store for its mutable records,
  leases, a shared work queue and a fan-out for browser streams.
- A loop change, a model fix or a catalog change lands once, in the agent, and
  reaches the runtime as a paired release. The parity tests compare the runtime
  with the agent it ships.
- A turn depends on two processes. A worker that restarts or crashes, or whose
  drain runs out, ends the turns it holds (`AgentConnectionLostError`, not
  retried), so a hosted pool drains before it rolls and keeps a disruption budget.
- An installation's turns spread over its pool, so a worker adds turn capacity,
  up to the same ceiling of one runtime process. A rollout or a drain no longer
  cuts a turn that needs a new TCP connection.
- The runtime resolves the pool's workers, by DNS on a headless Service, with no
  API permission. A stale address is an unreachable worker before the session
  exists, so the runtime tries another; after, it is a lost connection.
- The count is exact only while the runtime is one process. Several processes
  would choose from the count each worker's readiness reports, and the worker's
  refusal still bounds a wrong choice.
- Each turn adds an ACP connection, and each tool call a round trip on it. The
  history crosses that connection on every turn, so its cost grows with the
  conversation.
- A local install runs one more container. The agent's image is published beside
  the runtime's, for every architecture the runtime's is.
- The runtime's tests stop running turns on the in-process engine and drive the
  scripted ACP agent instead, which already holds the generic runtime to the
  native record.
- A budgeted run depends on the gateway's count being shared across its replicas,
  so the gateway's state is part of how it scales.
- The ledger has one source per installation: the gateway where there is one, the
  agent's report where there is not. A call is counted the same whichever agent
  made it, and an agent that misreports its usage cannot change what a hosted
  run is charged.
- The seam depends on ACP drafts. A draft that changes is absorbed by a new schema
  version on both sides, which a release pair ships together.
- Removing the in-process engine removes the routing ADR-0062 decides: once the
  worker holds every term, every run goes to it.

## Alternatives considered

- **Keep both engines, the native one for local installs and the worker for
  hosted ones**: rejected. Two engines drift, and the one every new user and
  contributor meets first would be the one hosted tenants do not run.
- **One engine package that the runtime imports and the worker serves**:
  rejected. It keeps the loop on the runtime's one thread wherever the runtime
  runs it, and makes the engine's internals an API between two repositories.
- **The engine in the runtime's repository, with the worker as a second image**:
  rejected. nimblebrain-agent is a standalone ACP agent with its own contract and
  releases, which a host other than the runtime can drive.
- **Scale by running more runtime processes, with the engine in each**: rejected
  as the first step. It waits on the runtime's state work, and each process would
  still share its one thread between the loop and the control plane.
- **Keep the Service's client-IP affinity**: rejected. One runtime process is one
  client, so the pool never spreads an installation's turns.
- **Route by connection id at a proxy in front of the pool**: rejected. A new
  component and a hop on every request, learning what the runtime already knows.
- **Move a connection's state out of the worker**: rejected. A worker holds its
  sessions in memory, and an ACP connection belongs to the agent that accepted it.
- **A WebSocket transport, one TCP connection per ACP connection**: rejected. It
  keeps a connection on its worker through the Service, but the affinity still
  pins the client, so nothing spreads.
- **One worker pool for several installations**: rejected. It would hold several
  installations' sessions and model credentials in one process's memory.
