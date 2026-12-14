/**
 * The kernel scheduler. The rules it keeps are stated in `./types.ts`; this
 * file only implements them.
 *
 * Each slot (a job, or a job and one key) has one driver: a loop that sleeps
 * until the slot is due, runs it, and plans the next time from how the run
 * ended. A keyed job also has one lister, which keeps its slots matched to
 * `keys()`. The driver owns the slot's timer, so overlap and coalescing hold
 * by construction: there is one loop per slot, and it runs one thing at a time.
 */

import { jobDurationSeconds, jobLastSuccessTimestamp, jobRunsTotal } from "../api/metrics.ts";
import { log } from "../observability/log.ts";
import { realClock } from "./clock.ts";
import {
  type Clock,
  DEFAULT_JITTER,
  DeadlineExceededError,
  JOB_OUTCOMES,
  type Job,
  JobCancelledError,
  type JobHandle,
  type JobOutcome,
  type JobResult,
  type JobStatus,
  MAX_SLEEP_MS,
  MIN_RUN_GAP_MS,
  type RunReason,
  type Scheduler,
  SchedulerStoppedError,
} from "./types.ts";

export interface SchedulerOptions {
  /** Default: the process's clock. Tests pass a fake one. */
  clock?: Clock;
  /** Uniform in [0, 1), for jitter and boot spread. Default `Math.random`. */
  random?: () => number;
}

const NEVER = Number.POSITIVE_INFINITY;

interface Slot {
  key?: string;
  /** When the first run is planned; read until the slot has run once. */
  firstRunAt: number;
  /** Whether the first run is the job's `atBoot` run (reason `boot`). */
  boot: boolean;
  /** The listing this slot was made in; a listing drops only slots made before it. */
  listing: number;
  /** A listing left this key out: drop the slot once no wake of it is pending. */
  unlisted: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  outcome: JobOutcome | null;
  failures: number;
  /** What the last run returned, until the next run starts. */
  nextAt: number | null;
  /** `lastEnd + jittered(every)`, once the slot has run. */
  backstopAt: number;
  /** The earliest pending wake. */
  wakeAt: number | null;
  /** When the current wait began, and how long the scheduler has slept in it. */
  waitStart: number;
  slept: number;
  running: boolean;
  controller: AbortController | null;
  sleeper: AbortController | null;
}

/** One registered job and everything the scheduler holds for it. */
class Entry {
  readonly jitter: number;
  readonly concurrency: number;
  readonly keyed: boolean;
  started = false;
  cancelled = false;
  cancelling: Promise<void> | null = null;
  /** An unkeyed job's one slot is under the key "". */
  readonly slots = new Map<string, Slot>();
  /** Every driver and the lister, removed as each exits. */
  readonly loops = new Set<Promise<void>>();
  listings = 0;
  listerSleeper: AbortController | null = null;
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly job: Job) {
    this.jitter = job.jitter ?? DEFAULT_JITTER;
    this.concurrency = job.concurrency ?? 1;
    this.keyed = job.keys !== undefined;
  }

  track(loop: Promise<void>): void {
    this.loops.add(loop);
    void loop.finally(() => this.loops.delete(loop));
  }

  /** Room for one more key in flight: at once when there is some, else in arrival order. */
  acquire(): Promise<void> {
    if (this.inFlight < this.concurrency) {
      this.inFlight++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.inFlight++;
        resolve();
      });
    });
  }

  release(): void {
    this.inFlight--;
    this.waiters.shift()?.();
  }

  /** Abort everything pending, so the loops see the job has stopped and exit. */
  halt(reason: Error): void {
    this.listerSleeper?.abort();
    for (const slot of this.slots.values()) {
      slot.sleeper?.abort();
      slot.controller?.abort(reason);
    }
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

/** The time a slot is next due, as `types.ts` states it. */
function dueAt(slot: Slot): number {
  const wake = slot.wakeAt ?? NEVER;
  if (slot.lastEnd === null) return Math.min(slot.firstRunAt, wake);
  const next = Math.min(slot.nextAt ?? NEVER, slot.backstopAt, wake);
  return Math.max(next, slot.lastEnd + MIN_RUN_GAP_MS);
}

/** A slot a listing left out goes once no wake of it is pending. */
function droppable(slot: Slot): boolean {
  return slot.unlisted && slot.wakeAt === null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The `nextAt` a run returned, when it is a usable time. */
function returnedNextAt(result: JobResult): number | null {
  const nextAt = result && typeof result === "object" ? result.nextAt : undefined;
  return typeof nextAt === "number" && Number.isFinite(nextAt) ? nextAt : null;
}

/** A run's settlement, a synchronous throw included. */
async function attempt(
  run: () => Promise<JobResult>,
): Promise<{ ok: true; value: JobResult } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function rejectJob(job: Job, what: string): never {
  throw new RangeError(`[scheduler] job ${job.name}: ${what}`);
}

/** Throw on a job the scheduler cannot keep its rules for. */
function validate(job: Job): void {
  const bad = (what: string): never => rejectJob(job, what);
  if (!job.name) bad("a job needs a name");
  if (!(Number.isFinite(job.every) && job.every >= MIN_RUN_GAP_MS)) {
    bad(`every must be at least ${MIN_RUN_GAP_MS} ms`);
  }
  if (!(Number.isFinite(job.deadlineMs) && job.deadlineMs > 0)) bad("deadlineMs must be positive");
  const jitter = job.jitter ?? DEFAULT_JITTER;
  if (!(jitter >= 0 && jitter < 1)) bad("jitter must be in [0, 1)");
  validateShape(job);
}

/** The keyed and boot options: present only where they apply, and in range. */
function validateShape(job: Job): void {
  const bad = (what: string): never => rejectJob(job, what);
  if (job.concurrency !== undefined) {
    if (!job.keys) bad("concurrency applies to a keyed job only");
    const c = job.concurrency;
    if (!((Number.isInteger(c) && c >= 1) || c === Number.POSITIVE_INFINITY)) {
      bad("concurrency must be an integer of at least 1, or Infinity");
    }
  }
  if (job.atBoot && typeof job.atBoot === "object") {
    const { delayMs, spreadMs = 0 } = job.atBoot;
    if (!(delayMs >= 0 && spreadMs >= 0)) bad("atBoot delays must not be negative");
  }
}

class KernelScheduler implements Scheduler {
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly entries = new Map<string, Entry>();
  private started = false;
  private stopped = false;

  constructor(opts: SchedulerOptions) {
    this.clock = opts.clock ?? realClock;
    this.random = opts.random ?? Math.random;
  }

  register(job: Job): JobHandle {
    if (this.stopped) throw new Error(`[scheduler] stopped; job ${job.name} cannot be registered`);
    if (this.entries.has(job.name)) {
      throw new Error(`[scheduler] a job named ${job.name} is already registered`);
    }
    validate(job);
    const entry = new Entry(job);
    this.entries.set(job.name, entry);
    // Every outcome from 0, so its first run is an increase like any other.
    // Only a registered job is exported; the series stay after `cancel()`,
    // since another scheduler in the process may hold a job of the same name.
    for (const outcome of JOB_OUTCOMES) jobRunsTotal.inc({ job: job.name, outcome }, 0);
    if (this.started) this.startEntry(entry);
    return {
      wake: (opts = {}) => this.wake(entry, opts),
      cancel: () => this.cancel(entry),
    };
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const entry of this.entries.values()) this.startEntry(entry);
  }

  async stop(graceMs: number): Promise<void> {
    this.stopped = true;
    const reason = new SchedulerStoppedError();
    const loops: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      entry.halt(reason);
      loops.push(...entry.loops);
    }
    const grace = new AbortController();
    await Promise.race([
      Promise.all(loops),
      this.clock.sleep(Math.min(Math.max(graceMs, 0), MAX_SLEEP_MS), grace.signal),
    ]);
    grace.abort();
  }

  status(): JobStatus[] {
    const out: JobStatus[] = [];
    for (const entry of this.entries.values()) {
      for (const slot of entry.slots.values()) out.push(this.slotStatus(entry, slot));
    }
    return out;
  }

  private slotStatus(entry: Entry, slot: Slot): JobStatus {
    const due = dueAt(slot);
    const planned = entry.started && this.live(entry) && !slot.running && due !== NEVER;
    return {
      name: entry.job.name,
      ...(slot.key !== undefined ? { key: slot.key } : {}),
      exclusive: entry.job.exclusive === true,
      running: slot.running,
      lastStart: slot.lastStart,
      lastEnd: slot.lastEnd,
      outcome: slot.outcome,
      failures: slot.failures,
      nextAt: planned ? due : null,
    };
  }

  private live(entry: Entry): boolean {
    return !this.stopped && !entry.cancelled;
  }

  private jittered(entry: Entry): number {
    return entry.job.every * (1 + entry.jitter * (2 * this.random() - 1));
  }

  private firstDelay(entry: Entry): number {
    const atBoot = entry.job.atBoot;
    if (atBoot === true) return 0;
    if (atBoot && typeof atBoot === "object") {
      return atBoot.delayMs + this.random() * (atBoot.spreadMs ?? 0);
    }
    return this.jittered(entry);
  }

  private newSlot(entry: Entry, key: string | undefined, firstRunAt: number, boot: boolean): Slot {
    const slot: Slot = {
      ...(key !== undefined ? { key } : {}),
      firstRunAt,
      boot,
      listing: entry.listings,
      unlisted: false,
      lastStart: null,
      lastEnd: null,
      outcome: null,
      failures: 0,
      nextAt: null,
      backstopAt: NEVER,
      wakeAt: null,
      waitStart: this.clock.now(),
      slept: 0,
      running: false,
      controller: null,
      sleeper: null,
    };
    entry.slots.set(key ?? "", slot);
    return slot;
  }

  private startEntry(entry: Entry): void {
    if (entry.started) return;
    entry.started = true;
    const now = this.clock.now();
    if (entry.keyed) {
      // Slots a wake made before the start get their drivers now.
      for (const slot of entry.slots.values()) {
        slot.waitStart = now;
        entry.track(this.drive(entry, slot));
      }
      entry.track(this.list(entry));
      return;
    }
    const slot = entry.slots.get("") ?? this.newSlot(entry, undefined, NEVER, false);
    slot.firstRunAt = now + this.firstDelay(entry);
    slot.boot = Boolean(entry.job.atBoot);
    slot.waitStart = now;
    entry.track(this.drive(entry, slot));
  }

  /** The slot's one loop: wait until due, run, repeat, until the job stops or the key goes. */
  private async drive(entry: Entry, slot: Slot): Promise<void> {
    while (this.live(entry) && !droppable(slot)) {
      if (!this.isDue(slot)) {
        await this.sleepToward(entry, slot);
        continue;
      }
      await this.runHeld(entry, slot);
    }
    if (droppable(slot) && entry.slots.get(slot.key ?? "") === slot) {
      entry.slots.delete(slot.key ?? "");
    }
  }

  /** Run the slot once inside the job's concurrency, unless the job or the key went while it waited. */
  private async runHeld(entry: Entry, slot: Slot): Promise<void> {
    if (entry.keyed) await entry.acquire();
    try {
      if (this.live(entry) && !droppable(slot)) await this.runOnce(entry, slot);
    } finally {
      if (entry.keyed) entry.release();
    }
  }

  /** Due when the wall clock reaches the time, or the whole planned wait has been slept. */
  private isDue(slot: Slot): boolean {
    const due = dueAt(slot);
    return this.clock.now() >= due || slot.slept >= due - slot.waitStart;
  }

  /** One sleep toward the slot's time, capped at `every` and at what a timer holds. */
  private async sleepToward(entry: Entry, slot: Slot): Promise<void> {
    const due = dueAt(slot);
    const before = this.clock.now();
    const wait = Math.min(
      due - before,
      due - slot.waitStart - slot.slept,
      entry.job.every,
      MAX_SLEEP_MS,
    );
    const sleeper = new AbortController();
    slot.sleeper = sleeper;
    await this.clock.sleep(wait, sleeper.signal);
    slot.sleeper = null;
    // A sleep a wake cut short counts what passed on the wall clock, bounded
    // by the sleep, so a jump during it neither runs the slot early nor late.
    slot.slept += sleeper.signal.aborted
      ? Math.min(Math.max(this.clock.now() - before, 0), wait)
      : wait;
  }

  private reasonFor(slot: Slot, start: number): RunReason {
    if (slot.wakeAt !== null && slot.wakeAt <= start) {
      slot.wakeAt = null;
      return "wake";
    }
    return slot.lastEnd === null && slot.boot ? "boot" : "timer";
  }

  private async runOnce(entry: Entry, slot: Slot): Promise<void> {
    const { job } = entry;
    const start = this.clock.now();
    const reason = this.reasonFor(slot, start);
    slot.nextAt = null;
    slot.lastStart = start;
    slot.running = true;
    const controller = new AbortController();
    slot.controller = controller;

    // The deadline is a sleep on the same clock, cut short when the run settles.
    const deadline = new AbortController();
    let overran = false;
    void this.clock.sleep(Math.min(job.deadlineMs, MAX_SLEEP_MS), deadline.signal).then(() => {
      if (deadline.signal.aborted) return;
      overran = true;
      controller.abort(new DeadlineExceededError(job.name, job.deadlineMs));
    });

    const ran = await attempt(() =>
      job.run({
        signal: controller.signal,
        ...(slot.key !== undefined ? { key: slot.key } : {}),
        reason,
        failures: slot.failures,
      }),
    );
    deadline.abort();
    const outcome: JobOutcome = overran ? "deadline" : ran.ok ? "ok" : "error";
    this.settle(
      entry,
      slot,
      outcome,
      ran.ok && outcome === "ok" ? returnedNextAt(ran.value) : null,
      ran.ok ? null : ran.error,
    );
  }

  /** Record how a run ended and plan the slot's next wait. */
  private settle(
    entry: Entry,
    slot: Slot,
    outcome: JobOutcome,
    nextAt: number | null,
    error: unknown,
  ): void {
    const { job } = entry;
    const end = this.clock.now();
    const start = slot.lastStart ?? end;
    slot.running = false;
    slot.controller = null;
    slot.lastEnd = end;
    slot.outcome = outcome;
    slot.nextAt = nextAt;
    jobRunsTotal.inc({ job: job.name, outcome });
    jobDurationSeconds.observe({ job: job.name }, Math.max(end - start, 0) / 1000);
    if (outcome === "ok") {
      slot.failures = 0;
      jobLastSuccessTimestamp.set({ job: job.name }, end / 1000);
    } else {
      slot.failures++;
      log.warn(
        outcome === "deadline"
          ? `[scheduler] job ${job.name} overran its deadline; the next run is at the backstop`
          : `[scheduler] job ${job.name} threw; the next run is at the backstop`,
        {
          job: job.name,
          ...(slot.key !== undefined ? { key: slot.key } : {}),
          failures: slot.failures,
          deadline_ms: job.deadlineMs,
          ...(outcome === "error" ? { error: errorMessage(error) } : {}),
        },
      );
    }
    slot.backstopAt = end + this.jittered(entry);
    slot.waitStart = end;
    slot.slept = 0;
  }

  /** A keyed job's lister: `keys()` now, then again one backstop after each listing ends. */
  private async list(entry: Entry): Promise<void> {
    const keys = entry.job.keys;
    if (!keys) return;
    let first = true;
    while (this.live(entry)) {
      entry.listings++;
      const listing = entry.listings;
      try {
        const listed = await keys();
        if (!this.live(entry)) return;
        this.matchKeys(entry, listed, listing, first);
        first = false;
      } catch (err) {
        log.warn(`[scheduler] job ${entry.job.name} could not list its keys; keeping the last`, {
          job: entry.job.name,
          error: errorMessage(err),
        });
      }
      await this.sleepElapsed(entry, this.jittered(entry));
    }
  }

  /** Sleep `ms` of elapsed time in pieces a timer can hold, cut short when the job stops. */
  private async sleepElapsed(entry: Entry, ms: number): Promise<void> {
    let remaining = ms;
    while (remaining > 0 && this.live(entry)) {
      const step = Math.min(remaining, MAX_SLEEP_MS);
      const sleeper = new AbortController();
      entry.listerSleeper = sleeper;
      await this.clock.sleep(step, sleeper.signal);
      entry.listerSleeper = null;
      remaining -= step;
    }
  }

  /** Match a keyed job's slots to one listing. */
  private matchKeys(entry: Entry, keys: readonly string[], listing: number, first: boolean): void {
    const listed = new Set(keys);
    for (const [key, slot] of entry.slots) {
      if (listed.has(key)) {
        slot.unlisted = false;
      } else if (slot.listing < listing) {
        slot.unlisted = true;
        slot.sleeper?.abort();
      }
    }
    const now = this.clock.now();
    for (const key of listed) {
      if (entry.slots.has(key)) continue;
      const slot = first
        ? this.newSlot(entry, key, now + this.firstDelay(entry), Boolean(entry.job.atBoot))
        : this.newSlot(entry, key, now, false);
      entry.track(this.drive(entry, slot));
    }
  }

  private wake(entry: Entry, opts: { key?: string; at?: number }): void {
    if (opts.key !== undefined && !entry.keyed) {
      throw new TypeError(`[scheduler] job ${entry.job.name} is not keyed; wake it without a key`);
    }
    if (!this.live(entry)) return;
    const at = opts.at ?? this.clock.now();
    for (const slot of this.wakeTargets(entry, opts.key)) {
      slot.wakeAt = Math.min(slot.wakeAt ?? NEVER, at);
      slot.sleeper?.abort();
    }
  }

  private wakeTargets(entry: Entry, key: string | undefined): Slot[] {
    if (!entry.keyed) {
      return [entry.slots.get("") ?? this.newSlot(entry, undefined, NEVER, false)];
    }
    if (key === undefined) return [...entry.slots.values()];
    const known = entry.slots.get(key);
    if (known) return [known];
    const slot = this.newSlot(entry, key, NEVER, false);
    if (entry.started) entry.track(this.drive(entry, slot));
    return [slot];
  }

  private cancel(entry: Entry): Promise<void> {
    if (entry.cancelling) return entry.cancelling;
    entry.cancelled = true;
    entry.halt(new JobCancelledError(entry.job.name));
    entry.cancelling = Promise.all([...entry.loops]).then(() => {
      if (this.entries.get(entry.job.name) === entry) this.entries.delete(entry.job.name);
    });
    return entry.cancelling;
  }
}

/** Create a scheduler. Nothing runs until `start()`. */
export function createScheduler(opts: SchedulerOptions = {}): Scheduler {
  return new KernelScheduler(opts);
}
