# Scheduling

Scope: `src/scheduling/`, the kernel scheduler: the one owner of time in a runtime process. The rules a job may rely on are the doc comments in `types.ts`, and nowhere else; `test/unit/scheduling/scheduler.test.ts` has a test for each one on the fake clock.

- **Periodic work the runtime does on its own is a job.** Register it on `Runtime.getScheduler()` with what must be true of its runs (`every`, `deadlineMs`, `atBoot`, `keys`, `exclusive`) and never build its own `setInterval`, `setTimeout` loop, overlap flag or backoff timer. The scheduler gives every job the same overlap, coalescing, deadline, shutdown and metrics rules, so a loop that keeps its own timer escapes all of them.
- **One scheduler per process, owned by the `Runtime`.** `Runtime.start` starts it at the top of the boot, so a job registered later (at the end of the boot, or by the server) starts from its registration. `Runtime.shutdown` calls `stop(grace)` first, so a run in flight finishes while the services it uses still run.
- **A job paces itself by returning `nextAt`; `every` is only its backstop.** An expected failure (an upstream that is down) returns a `nextAt` with the job's backoff; a throw means something unexpected and costs a run at the backstop. Pick `every` no shorter than the longest wait `nextAt` asks for, since the next time is the earlier of the two.
- **`exclusive` states that a job must run in one process.** Nothing enforces it until the Leases provider exists; this process is the only one and owns every exclusive job. Mark a job exclusive when two processes running it would do the work twice against one store or one upstream account (a purge, a reconcile, a sweep of a shared provider key).
- **Keys are opaque.** A keyed job (one slot per workspace, say) lists its keys through `keys()`; the scheduler never reads a key, names no plugin, connector or workspace, and never labels a metric with one.
- **A `concurrency` cap delays a key by the keys ahead of it.** A due key waits for room, so its run starts late by a wait that grows with the number of keys, and `every` and `nextAt` hold only from when it gets room. A keyed job that promises each key a run by a time (`tasks.due`'s call before `until`) sets `concurrency: Infinity`; a cap is for work whose lateness costs nothing (`plugins.required`).
- **The job name is a fixed, dotted identifier** (`connectors.health`, `workspace.purge`): the metric label and, with Leases, the lease name. Never build one from data.
- **Tests run on the fake clock** (`createFakeClock`, `fake-clock.ts`): pass it as `createScheduler({ clock, random })` and drive time with `advance` and `jump`. Never sleep real time in a test of a job's timing.

## The jobs

Every job the runtime registers. A new job adds its row here in the PR that registers it. `nextAt` is the job's own pacing; "every" is the backstop.

| Job | Owner (registers it) | Cadence | Exclusive / keyed | Talks to |
|---|---|---|---|---|
| `connectors.health` | `HealthMonitor.schedule` (`src/tools/health-monitor.ts`), from `startServer` | every 30 s, no jitter | neither | every MCP connector source's transport; restarts the dead |
| `gateway.providers` | `watchGatewayProviders` (`src/runtime/model-gateway-providers.ts`), with a model gateway only | at boot, then each minute; backoff 2 s to 5 min through `nextAt` | neither | the model gateway's `/providers` |
| `connections.revalidate` | `ConnectionRevalidator.schedule` (`src/connectors/runtime/connection-revalidator.ts`), from `startServer`, with a provider probe only | every 5 min (`NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS`), first run spread over one interval | exclusive | each managed-connector provider's account API; the connection lifecycle |
| `workspace.purge` | `schedulePurgeReconcile` (`src/workspace/purge-reconcile.ts`), from `Runtime.start` | at boot, then hourly, no jitter | exclusive | the workspace store; `delete_workspace` on every bound server; connectors; `CredentialStore` |
| `tasks.due` | `createRunWorker` (`src/runtime/run-worker.ts`), at `RunWorker.start`, with a tasks plugin bound only | each workspace at its serve, on the change hint and on the tasks server's reconnect; then one horizon (15 min) before the answer's `nextAt`; 30 s after a failed call; backstop 10 min ±10%; no concurrency cap, so no workspace's call waits on another's and each comes before its last `until` | keyed by workspace served; not exclusive (enqueue is idempotent) | the tasks plugin's `due` and its hint watch; the work queue |
| `work.claim` | `createRunWorker` (`src/runtime/run-worker.ts`), at `RunWorker.start`, with a tasks plugin bound only | at start, on an enqueue, on a run slot freed, at each known `notBefore` or retry time; backstop 5 s, no jitter | neither | the work queue; run admission; each claimed run's `begin_run` |
| `runs.retention` | `scheduleRunRetention` (`src/runtime/run-retention.ts`), from `Runtime.start`, with a tasks plugin bound only | each workspace 10 to 20 min after boot (the only window to revert a shortened `runs.retentionDays`), then every 24 h ±10%; after 5 min of calls with more to delete it yields and resumes 1 min later | exclusive, keyed by live workspace, one at a time | the tasks plugin's `delete_runs`, 60 s a call |
| `plugins.required` | `scheduleRequiredReconcile` (`src/tools/plugin-required.ts`), from `Runtime.start`, with a required catalog only | at boot and on a workspace's creation, then every 5 min per workspace, 4 at a time | exclusive, keyed by workspace | the catalog listings; the plugin install path |
| `catalogs.refresh` | `Runtime.start` (`src/runtime/runtime.ts`), with an unpinned catalog only | at boot, then earliest unpinned catalog's `nextReadAt` (its `refreshMinutes`, or 60 s retry on a failed listing or plain-connector artifact read), no jitter; backstop longest unpinned `refreshMinutes` | neither | the configured catalog listings; installed connectors' `PlacementRegistry` entries; `placements.changed` SSE event |

An operator reads the jobs two ways. Without sign-in, only as metrics on `/metrics`, labelled by job name and never by key, since a key is a workspace id: runs by outcome, duration, last success, and the next planned run (`nb_job_next_run_timestamp`, read from `status()` at each scrape). Per slot, key included, through `nb__status` scope `jobs` (org admins only), from `reportJobs` in `report.ts`. There is no unauthenticated job endpoint: anything it could show without a key, the metrics show.

## What is not a job

- **Per-run timers**: a run's lease renewal, its maximum duration, an `end_run` retry. They live and die with one run, not with the process.
- **Deadlines inside a call** (`AbortSignal.timeout`, a `setTimeout` racing a promise, a contract call's `deadlineMs`): a bound on one operation, not periodic work. A job's own calls take its run's `signal`, so its deadline and the scheduler's stop reach them (`tasks.due`'s `due`).
- **Rate limiters, SSE heartbeats, flow registries, the MCP task sweeper**: per-request or per-connection machinery whose timing belongs to that mechanism.
- **A plugin's own timers**: a plugin runs in its own server and schedules its own work.
- **Owed work** (a run that must happen once, a delivery to retry): an item on the work queue, which a job may claim but never replaces. A tick is not owed work.
