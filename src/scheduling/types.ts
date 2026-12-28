/**
 * The kernel scheduler: the one owner of time in a runtime process.
 *
 * A job is periodic work the runtime does on its own (a health check, a
 * refresh, a reconcile). It declares what must be true of its runs (how often,
 * how long, one at a time, per key, owned by one process) and the scheduler
 * enforces it, so no job builds its own timer, overlap guard or backoff. This
 * file is the contract: every rule a job may rely on is written here, and
 * `test/unit/scheduling/scheduler.test.ts` tests each one on the fake clock.
 * What is and is not a job is in `src/scheduling/AGENTS.md`.
 *
 * ## Runs
 *
 * A **slot** is what one run occupies: the job itself, or, for a keyed job,
 * the job and one key. The rules below hold per slot.
 *
 * - **No overlap.** A slot never runs twice at once. A wake that arrives while
 *   the slot runs is kept, and every such wake together causes at most one
 *   further run after this one ends (the "again" run).
 * - **Coalescing.** Missed times are never caught up. However long a run takes
 *   or a process sleeps, a slot has one next time, and the times it passed
 *   cause one run, not one per time passed.
 * - **Next time.** When a run ends at `lastEnd`, the next starts at
 *
 *   `max(min(nextAt ?? ∞, lastEnd + jittered(every), wakeAt ?? ∞), lastEnd + MIN_RUN_GAP_MS)`
 *
 *   where `nextAt` is what the run returned (only a run that returned), and
 *   `wakeAt` the earliest pending wake. A `nextAt` or `wakeAt` at or before
 *   now is not refused: the run starts as soon as the floor allows. The floor
 *   (`MIN_RUN_GAP_MS`, 1 s) keeps a job that keeps answering a past `nextAt`
 *   from spinning; it applies only after a run, never to a slot's first run.
 * - **Jitter.** `jittered(every)` is `every × (1 + jitter × u)`, with `u`
 *   uniform in [-1, 1] and drawn again for each run. It applies to the
 *   backstop only: a `nextAt` or a wake's `at` is kept exactly.
 * - **First run.** From the time the slot starts (`start()`, or registration
 *   after `start()`, or the listing that first names a key): `atBoot` absent
 *   or false, after `jittered(every)`; `atBoot: true`, at once; `atBoot: {
 *   delayMs, spreadMs }`, after `delayMs + u × spreadMs` with `u` uniform in
 *   [0, 1), drawn per slot.
 *
 * ## Clock
 *
 * Every time is epoch milliseconds on the scheduler's `Clock`. A single sleep
 * lasts at most `min(every, MAX_SLEEP_MS)`, so a time farther away (an `every`
 * of a year, a far `nextAt`) is reached by several sleeps, and the clock is
 * read again each time one fires. A slot is due when the clock reaches its
 * time or when the scheduler has slept the whole wait it planned, whichever
 * comes first: a forward jump of the wall clock starts the run at the next
 * fire, and a backward jump never postpones it. Timers never keep the process
 * alive.
 *
 * ## Deadlines and errors
 *
 * - **Deadline.** `deadlineMs` after a run starts, its `signal` is aborted and
 *   the run counts as an overrun (outcome `deadline`). The slot stays occupied
 *   until the run's promise settles, however long that takes: abort asks the
 *   job to stop, it does not free the slot. What an overrun run returns is
 *   discarded.
 * - **Throw.** A run that throws (or rejects) did something unexpected: the
 *   error is logged, `failures` grows by one, and the next run is the backstop
 *   (`lastEnd + jittered(every)`, or an earlier wake). A failure the job
 *   expects (an upstream that is down) is not a throw: the job returns a
 *   `nextAt` that encodes its own backoff.
 * - `failures` counts the consecutive runs that threw or overran; a run that
 *   returns resets it to 0.
 *
 * ## Delivery
 *
 * At most one run per due time, and at least one run per `jittered(every)`
 * while the job is registered and the scheduler runs: `every` is the job's
 * backstop, the promise that holds when every `nextAt` and wake is lost. On a
 * keyed job with a `concurrency` cap, a key's run also waits for room, so both
 * bounds hold from the time the key gets room; with no cap they hold as stated.
 *
 * ## Ownership
 *
 * An `exclusive` job runs in only one process of a deployment at a time. The
 * owner is decided by the Leases provider, which does not exist yet: this
 * process is the only one, so it owns every exclusive job, `fence` is never
 * set, and the outcome `not_owner` is never recorded. `exclusive` is declared
 * now so each job states the rule it needs before a second process exists.
 *
 * ## Shutdown
 *
 * `stop(graceMs)` refuses every new run at once, aborts the signal of every
 * run in flight, and waits up to `graceMs` for them to settle. The runtime
 * calls it first in its shutdown, so a run in flight finishes while the
 * services it uses still run.
 *
 * ## Metrics
 *
 * Every run is recorded, labelled by job name and never by key (keys are
 * unbounded): `nb_job_runs_total{job,outcome}` with outcome `ok`, `error`,
 * `deadline` or `not_owner`, each exported at 0 from the job's registration,
 * so once the 0 has been scraped, an increase over it counts the first run
 * like any other; `nb_job_duration_seconds{job}`; and
 * `nb_job_last_success_timestamp{job}`, the epoch seconds of the last run that
 * returned; and `nb_job_next_run_timestamp{job}`, the epoch seconds of the
 * job's earliest planned run, read from `status()` at scrape time.
 */

/** The shortest gap between the end of one run of a slot and the start of the next. */
export const MIN_RUN_GAP_MS = 1_000;

/**
 * The longest single sleep: the largest delay a JavaScript timer holds (a
 * signed 32-bit millisecond count, about 24.8 days). A larger delay is not
 * clamped by the runtime but replaced with 1 ms, so it is never asked for.
 */
export const MAX_SLEEP_MS = 2 ** 31 - 1;

/** The jitter fraction a job that names none gets. */
export const DEFAULT_JITTER = 0.1;

/** Where the scheduler reads the time and waits. One real implementation, one fake for tests. */
export interface Clock {
  /** The wall-clock time, epoch milliseconds. It may jump either way. */
  now(): number;
  /**
   * Resolve after `ms` milliseconds, or as soon as `signal` aborts (already
   * aborted: at once). Never rejects. `ms` is in [0, `MAX_SLEEP_MS`]; the
   * scheduler never asks for more. The real clock's timer does not keep the
   * process alive.
   */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Why a run started. */
export type RunReason =
  /** The slot's first run, at its `atBoot` time. */
  | "boot"
  /** Its time came: the backstop, or a returned `nextAt`. */
  | "timer"
  /** A pending wake came due. A wake due at the same time as a timer wins. */
  | "wake";

/** What a run receives. */
export interface JobContext {
  /**
   * Aborted when the run passes its deadline, when its job is cancelled, and
   * when the scheduler stops; its `reason` says which (`DeadlineExceededError`,
   * `JobCancelledError`, `SchedulerStoppedError`). A job passes it to the I/O
   * it does and returns soon after it aborts. I/O that reads the reason treats
   * only `DeadlineExceededError` as a deadline passed; the other two are a
   * deliberate stop.
   */
  signal: AbortSignal;
  /** The key this run is for; present exactly when the job is keyed. */
  key?: string;
  reason: RunReason;
  /** Consecutive runs of this slot before this one that threw or overran their deadline. */
  failures: number;
  /**
   * The fencing token of this process's lease on an exclusive job, which a
   * store keyed by the job can use to refuse a stale owner's writes. Never set
   * until a Leases provider exists (see Ownership above).
   */
  fence?: number;
}

/**
 * What a run returns. `nextAt` (epoch ms) asks for the next run at that time,
 * when it is earlier than the backstop; it is how a job paces itself, its
 * backoff included. Nothing, or no `nextAt`: the backstop decides.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a job with nothing to say returns nothing; `undefined` would make every such `async () => {}` a type error.
export type JobResult = void | { nextAt?: number };

/** Periodic work, declared once and run by the scheduler. */
export interface Job {
  /**
   * Unique among the scheduler's jobs; its metric label and, with Leases, its
   * lease name. Dotted, area first: `connectors.health`, `workspace.purge`.
   */
  name: string;
  /** One run. Never called twice at once for one slot. */
  run(ctx: JobContext): Promise<JobResult>;
  /** The backstop, in ms: the longest a slot waits between runs. At least `MIN_RUN_GAP_MS`. */
  every: number;
  /**
   * The fraction of `every` the backstop varies by, in [0, 1). Default
   * `DEFAULT_JITTER`; 0 keeps an exact cadence. Never applied to `nextAt` or a
   * wake's `at`.
   */
  jitter?: number;
  /** How long a run may take, in ms, before its signal aborts. Positive. */
  deadlineMs: number;
  /** When the first run starts; see "First run" above. Default: after one `jittered(every)`. */
  atBoot?: boolean | { delayMs: number; spreadMs?: number };
  /**
   * Makes the job keyed: one slot per key, each with its own timer, runs and
   * `failures`. Called when the job starts and again `jittered(every)` after
   * each listing ends. A key a listing adds starts its slot (its first run as
   * "First run" above for the first listing, at once for a later one); a key
   * a listing leaves out is dropped once any run of it in flight has settled.
   * A listing that throws is logged and changes nothing. Keys are opaque: the
   * scheduler never reads one.
   */
  keys?: () => Promise<readonly string[]>;
  /**
   * Keyed jobs only: how many keys may run at once, an integer of at least 1,
   * or `Infinity` for no cap. Default 1. A due key waits for room, oldest
   * first, so under a cap a key's run starts after its time by as long as the
   * keys ahead of it take, a wait that grows with the number of keys. A job
   * that promises each key a run by a time (a call before a bound the key's
   * last run set) has no cap: each key then starts at its own time.
   */
  concurrency?: number;
  /**
   * Run in only one process of a deployment at a time. Declared now and shown
   * in `status()`; with no Leases provider this process is always the owner
   * (see Ownership above).
   */
  exclusive?: boolean;
}

/** What `register` returns: the job's controls. */
export interface JobHandle {
  /**
   * Ask for a run. `at` (epoch ms, default now) is when it is due; the
   * earliest pending wake of a slot is kept, and a run that starts at or after
   * it satisfies it. A wake while the slot runs causes the one "again" run.
   * On a keyed job, `key` names the slot, and a key no listing has named yet
   * gets a slot until the next listing; without `key` every listed key is
   * woken. `key` on a job that is not keyed throws. After `cancel()` or
   * `stop()`, does nothing.
   */
  wake(opts?: { key?: string; at?: number }): void;
  /**
   * Stop the job: no run starts after the call, the signal of every run in
   * flight aborts, and the promise resolves when those runs have settled
   * (however long that takes). The name is free to register again once it
   * resolves. Calling it again returns the same promise.
   */
  cancel(): Promise<void>;
}

/** How one slot stands. */
export interface JobStatus {
  name: string;
  /** Present for a keyed job's slot. */
  key?: string;
  exclusive: boolean;
  /** Whether a run of the slot is in flight. */
  running: boolean;
  /** When the last run started and ended, epoch ms; null before the first. */
  lastStart: number | null;
  lastEnd: number | null;
  /** How the last run ended; null before the first. */
  outcome: JobOutcome | null;
  /** As `JobContext.failures` for the slot's next run. */
  failures: number;
  /** When the next run is planned, epoch ms; null while one runs, before `start()`, and after the job stops. */
  nextAt: number | null;
}

/** How a run ended: returned, threw, overran its deadline, or was not this process's to run. */
export const JOB_OUTCOMES = ["ok", "error", "deadline", "not_owner"] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

/** The one owner of time in a process. */
export interface Scheduler {
  /**
   * Add a job. Its slots start with `start()`, or at once when the scheduler
   * has started. Throws on a name already registered, on an invalid job
   * (`every` below `MIN_RUN_GAP_MS`, a `deadlineMs` that is not positive, a
   * `jitter` outside [0, 1), a `concurrency` below 1 or on a job with no
   * `keys`), and after `stop()`.
   */
  register(job: Job): JobHandle;
  /** Start every job registered so far; later ones start as they register. Idempotent; does nothing after `stop()`. */
  start(): void;
  /**
   * Refuse every new run, abort every run in flight, and resolve once they
   * have settled or `graceMs` has passed, whichever is first. Never rejects.
   * Calling it again waits again, up to its own grace.
   */
  stop(graceMs: number): Promise<void>;
  /** One entry per slot, by job registration order, then key listing order. */
  status(): JobStatus[];
}

/** The `reason` a run's signal aborts with at its deadline. */
export class DeadlineExceededError extends Error {
  constructor(job: string, deadlineMs: number) {
    super(`job ${job} passed its ${deadlineMs} ms deadline`);
    this.name = "DeadlineExceededError";
  }
}

/** The `reason` a run's signal aborts with when its job is cancelled. */
export class JobCancelledError extends Error {
  constructor(job: string) {
    super(`job ${job} was cancelled`);
    this.name = "JobCancelledError";
  }
}

/** The `reason` a run's signal aborts with when the scheduler stops. */
export class SchedulerStoppedError extends Error {
  constructor() {
    super("the scheduler stopped");
    this.name = "SchedulerStoppedError";
  }
}
