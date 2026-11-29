# Scheduling

Scope: `src/scheduling/`, the kernel scheduler: the one owner of time in a runtime process. The rules a job may rely on are the doc comments in `types.ts`, and nowhere else; `test/unit/scheduling/scheduler.test.ts` has a test for each one on the fake clock.

- **Periodic work the runtime does on its own is a job.** Register it on `Runtime.getScheduler()` with what must be true of its runs (`every`, `deadlineMs`, `atBoot`, `keys`, `exclusive`) and never build its own `setInterval`, `setTimeout` loop, overlap flag or backoff timer. The scheduler gives every job the same overlap, coalescing, deadline, shutdown and metrics rules, so a loop that keeps its own timer escapes all of them.
- **One scheduler per process, owned by the `Runtime`.** `Runtime.start` starts it at the top of the boot, so a job registered later (at the end of the boot, or by the server) starts from its registration. `Runtime.shutdown` calls `stop(grace)` first, so a run in flight finishes while the services it uses still run.
- **A job paces itself by returning `nextAt`; `every` is only its backstop.** An expected failure (an upstream that is down) returns a `nextAt` with the job's backoff; a throw means something unexpected and costs a run at the backstop. Pick `every` no shorter than the longest wait `nextAt` asks for, since the next time is the earlier of the two.
- **`exclusive` states that a job must run in one process.** Nothing enforces it until the Leases provider exists; this process is the only one and owns every exclusive job. Mark a job exclusive when two processes running it would do the work twice against one store or one upstream account (a purge, a reconcile, a sweep of a shared provider key).
- **Keys are opaque.** A keyed job (one slot per workspace, say) lists its keys through `keys()`; the scheduler never reads a key, names no plugin, connector or workspace, and never labels a metric with one.
- **The job name is a fixed, dotted identifier** (`connectors.health`, `workspace.purge`): the metric label and, with Leases, the lease name. Never build one from data.
- **Tests run on the fake clock** (`createFakeClock`, `fake-clock.ts`): pass it as `createScheduler({ clock, random })` and drive time with `advance` and `jump`. Never sleep real time in a test of a job's timing.

## What is not a job

- **Per-run timers**: a run's lease renewal, its maximum duration, an `end_run` retry. They live and die with one run, not with the process.
- **Deadlines inside a call** (`AbortSignal.timeout`, a `setTimeout` racing a promise): a bound on one operation, not periodic work.
- **Rate limiters, SSE heartbeats, flow registries, the MCP task sweeper**: per-request or per-connection machinery whose timing belongs to that mechanism.
- **A plugin's own timers**: a plugin runs in its own server and schedules its own work.
- **Owed work** (a run that must happen once, a delivery to retry): an item on the work queue, which a job may claim but never replaces. A tick is not owed work.
