import { describe, expect, it } from "bun:test";
import {
  jobDurationSeconds,
  jobLastSuccessTimestamp,
  jobRunsTotal,
} from "../../../src/api/metrics.ts";
import { createFakeClock, type FakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";
import {
  DeadlineExceededError,
  JOB_OUTCOMES,
  type Job,
  JobCancelledError,
  type JobContext,
  type JobResult,
  MAX_SLEEP_MS,
  MIN_RUN_GAP_MS,
  SchedulerStoppedError,
} from "../../../src/scheduling/types.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

let jobSeq = 0;
/** A job name no other test uses, so the process-wide metrics stay per test. */
function uniqueName(base: string): string {
  return `test.${base}.${++jobSeq}`;
}

interface Recorder {
  runs: Array<{ at: number; ctx: JobContext }>;
  inFlight: number;
  maxInFlight: number;
  /** Settle the oldest run in flight with this result (or throw). */
  finish(result?: JobResult | Error): void;
}

/**
 * A job body that records each run and holds it open until the test calls
 * `finish`, so overlap, deadlines and shutdown are observable.
 */
function recorder(
  clock: FakeClock,
  opts: { hold?: boolean } = {},
): Recorder & {
  run: (ctx: JobContext) => Promise<JobResult>;
} {
  const open: Array<(r: JobResult | Error) => void> = [];
  const rec = {
    runs: [] as Array<{ at: number; ctx: JobContext }>,
    inFlight: 0,
    maxInFlight: 0,
    finish(result?: JobResult | Error) {
      open.shift()?.(result);
    },
    run(ctx: JobContext): Promise<JobResult> {
      rec.runs.push({ at: clock.now(), ctx });
      rec.inFlight++;
      rec.maxInFlight = Math.max(rec.maxInFlight, rec.inFlight);
      if (!opts.hold) {
        rec.inFlight--;
        return Promise.resolve(undefined);
      }
      return new Promise<JobResult | Error>((resolve) => open.push(resolve)).then((r) => {
        rec.inFlight--;
        if (r instanceof Error) throw r;
        return r;
      });
    },
  };
  return rec;
}

function setup(random = 0.5) {
  const clock = createFakeClock();
  const scheduler = createScheduler({ clock, random: () => random });
  const t0 = clock.now();
  return { clock, scheduler, t0, since: (at: number) => at - t0 };
}

function job(over: Partial<Job> & Pick<Job, "run">): Job {
  return { name: uniqueName("job"), every: MINUTE, jitter: 0, deadlineMs: 10 * MINUTE, ...over };
}

/** The `nb_job_runs_total` series exported for one job, by outcome. */
async function seriesOf(name: string): Promise<Record<string, number>> {
  const { values } = await jobRunsTotal.get();
  return Object.fromEntries(
    values.filter((v) => v.labels.job === name).map((v) => [String(v.labels.outcome), v.value]),
  );
}

async function counterValue(name: string, outcome: string): Promise<number> {
  const { values } = await jobRunsTotal.get();
  return values.find((v) => v.labels.job === name && v.labels.outcome === outcome)?.value ?? 0;
}

describe("Scheduler: overlap", () => {
  it("never runs a slot twice at once, and every wake during a run makes one more run", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock, { hold: true });
    const handle = scheduler.register(job({ run: rec.run, atBoot: true }));
    scheduler.start();
    await clock.flush();
    expect(rec.runs).toHaveLength(1);

    handle.wake();
    handle.wake();
    await clock.advance(5 * SECOND);
    handle.wake();
    await clock.advance(5 * SECOND);
    expect(rec.runs).toHaveLength(1);

    rec.finish();
    await clock.flush();
    // The "again" run waits for the floor after the run's end.
    expect(rec.runs).toHaveLength(1);
    await clock.advance(MIN_RUN_GAP_MS);
    expect(rec.runs).toHaveLength(2);
    expect(rec.runs[1]?.ctx.reason).toBe("wake");
    expect(since(rec.runs[1]?.at ?? 0)).toBe(10 * SECOND + MIN_RUN_GAP_MS);

    rec.finish();
    // One "again" only: the next run is the backstop.
    await clock.advance(MINUTE - 1);
    expect(rec.runs).toHaveLength(2);
    await clock.advance(1);
    expect(rec.runs).toHaveLength(3);
    expect(rec.runs[2]?.ctx.reason).toBe("timer");
    expect(rec.maxInFlight).toBe(1);
    rec.finish();
    await scheduler.stop(0);
  });
});

describe("Scheduler: coalescing", () => {
  it("runs once after a run that outlasted many backstops, not once per backstop missed", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock, { hold: true });
    scheduler.register(job({ run: rec.run, every: 10 * SECOND, atBoot: true }));
    scheduler.start();
    await clock.advance(95 * SECOND);
    expect(rec.runs).toHaveLength(1);
    rec.finish();
    await clock.advance(10 * SECOND);
    expect(rec.runs).toHaveLength(2);
    expect(since(rec.runs[1]?.at ?? 0)).toBe(105 * SECOND);
    rec.finish();
    await scheduler.stop(0);
  });

  it("runs once when the wall clock jumps past many due times", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, every: 10 * SECOND }));
    scheduler.start();
    clock.jump(DAY);
    await clock.advance(10 * SECOND);
    expect(rec.runs).toHaveLength(1);
    await scheduler.stop(0);
  });
});

describe("Scheduler: next run", () => {
  it("starts the first run after one backstop when atBoot is absent", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run }));
    scheduler.start();
    await clock.advance(MINUTE - 1);
    expect(rec.runs).toHaveLength(0);
    await clock.advance(1);
    expect(rec.runs.map((r) => [since(r.at), r.ctx.reason])).toEqual([[MINUTE, "timer"]]);
    await scheduler.stop(0);
  });

  it("keeps a returned nextAt exactly when it is earlier than the backstop", async () => {
    const { clock, scheduler, since } = setup(0.99);
    const runs: number[] = [];
    scheduler.register(
      job({
        jitter: 0.5,
        atBoot: true,
        run: async () => {
          runs.push(clock.now());
          return { nextAt: clock.now() + 7_777 };
        },
      }),
    );
    scheduler.start();
    await clock.advance(20 * SECOND);
    expect(runs.map(since)).toEqual([0, 7_777, 15_554]);
    await scheduler.stop(0);
  });

  it("takes the backstop when nextAt is later than it", async () => {
    const { clock, scheduler, since } = setup();
    const runs: number[] = [];
    scheduler.register(
      job({
        atBoot: true,
        run: async () => {
          runs.push(clock.now());
          return { nextAt: clock.now() + DAY };
        },
      }),
    );
    scheduler.start();
    await clock.advance(2 * MINUTE);
    expect(runs.map(since)).toEqual([0, MINUTE, 2 * MINUTE]);
    await scheduler.stop(0);
  });

  it("runs a past nextAt at once, held to the 1 s floor after the run's end", async () => {
    const { clock, scheduler, since } = setup();
    const runs: number[] = [];
    scheduler.register(
      job({
        atBoot: true,
        run: async () => {
          runs.push(clock.now());
          return { nextAt: clock.now() - DAY };
        },
      }),
    );
    scheduler.start();
    await clock.advance(3 * SECOND);
    expect(runs.map(since)).toEqual([0, SECOND, 2 * SECOND, 3 * SECOND]);
    await scheduler.stop(0);
  });

  it("takes the earliest pending wake's at, exactly", async () => {
    const { clock, scheduler, t0, since } = setup();
    const rec = recorder(clock);
    const handle = scheduler.register(job({ run: rec.run }));
    scheduler.start();
    handle.wake({ at: t0 + 30 * SECOND });
    handle.wake({ at: t0 + 20_500 });
    handle.wake({ at: t0 + 40 * SECOND });
    await clock.advance(MINUTE);
    expect(rec.runs.map((r) => [since(r.at), r.ctx.reason])).toEqual([[20_500, "wake"]]);
    await clock.advance(20_500);
    expect(rec.runs).toHaveLength(2);
    expect(rec.runs[1]?.ctx.reason).toBe("timer");
    await scheduler.stop(0);
  });

  it("jitters the backstop by every × jitter either way", async () => {
    for (const [random, expected] of [
      [0, 0.8 * MINUTE],
      [0.5, MINUTE],
      [0.999_999, 1.2 * MINUTE - 0.012],
    ] as const) {
      const { clock, scheduler, since } = setup(random);
      const rec = recorder(clock);
      scheduler.register(job({ run: rec.run, jitter: 0.2 }));
      scheduler.start();
      await clock.advance(2 * MINUTE);
      expect(since(rec.runs[0]?.at ?? 0)).toBeCloseTo(expected, 1);
      await scheduler.stop(0);
    }
  });
});

describe("Scheduler: clock", () => {
  it("never sleeps longer than a timer holds, and keeps an every longer than that", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, every: 60 * DAY }));
    scheduler.start();
    await clock.advance(60 * DAY - 1);
    expect(rec.runs).toHaveLength(0);
    await clock.advance(1);
    expect(rec.runs.map((r) => since(r.at))).toEqual([60 * DAY]);
    expect(Math.max(...clock.sleeps)).toBeLessThanOrEqual(MAX_SLEEP_MS);
    await scheduler.stop(0);
  });

  it("never sleeps longer than every", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    const handle = scheduler.register(job({ run: rec.run, atBoot: true }));
    scheduler.start();
    handle.wake({ at: clock.now() + DAY });
    await clock.advance(10 * MINUTE);
    expect(Math.max(...clock.sleeps.filter((ms) => ms !== 10 * MINUTE))).toBeLessThanOrEqual(
      MINUTE,
    );
    await scheduler.stop(0);
  });

  it("starts a run at the next fire after the wall clock jumps forward", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, every: 60 * DAY }));
    scheduler.start();
    clock.jump(60 * DAY);
    await clock.advance(MAX_SLEEP_MS);
    expect(rec.runs).toHaveLength(1);
    expect(since(rec.runs[0]?.at ?? 0)).toBe(60 * DAY + MAX_SLEEP_MS);
    await scheduler.stop(0);
  });

  it("never postpones a run when the wall clock jumps back", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run }));
    scheduler.start();
    await clock.advance(10 * SECOND);
    clock.jump(-DAY);
    await clock.advance(50 * SECOND);
    expect(rec.runs).toHaveLength(1);
    await scheduler.stop(0);
  });
});

describe("Scheduler: deadline", () => {
  it("aborts the signal at the deadline and holds the slot until the run settles", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    const name = uniqueName("deadline");
    const handle = scheduler.register(
      job({ name, run: rec.run, atBoot: true, deadlineMs: 30 * SECOND }),
    );
    scheduler.start();
    await clock.advance(30 * SECOND - 1);
    const signal = rec.runs[0]?.ctx.signal;
    expect(signal?.aborted).toBe(false);
    await clock.advance(1);
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(DeadlineExceededError);

    handle.wake();
    await clock.advance(5 * MINUTE);
    expect(rec.runs).toHaveLength(1);
    expect(scheduler.status()[0]?.running).toBe(true);

    // What an overrun run returns is discarded: the next run is the backstop.
    rec.finish({ nextAt: clock.now() + 2 * SECOND });
    await clock.flush();
    expect(scheduler.status()[0]).toMatchObject({ outcome: "deadline", failures: 1 });
    expect(await counterValue(name, "deadline")).toBe(1);
    await clock.advance(MIN_RUN_GAP_MS);
    // The wake made during the run is still owed.
    expect(rec.runs).toHaveLength(2);
    expect(rec.runs[1]?.ctx).toMatchObject({ reason: "wake", failures: 1 });
    rec.finish();
    await scheduler.stop(0);
  });
});

describe("Scheduler: errors", () => {
  it("counts a throw as a failure and runs again at the backstop", async () => {
    const { clock, scheduler, since } = setup();
    const name = uniqueName("throws");
    const runs: Array<[number, number]> = [];
    let throws = 2;
    scheduler.register(
      job({
        name,
        atBoot: true,
        run: async (ctx) => {
          runs.push([since(clock.now()), ctx.failures]);
          if (throws-- > 0) throw new Error("upstream said no");
          return { nextAt: clock.now() + 5 * SECOND };
        },
      }),
    );
    scheduler.start();
    await clock.advance(2 * MINUTE + 5 * SECOND);
    expect(runs).toEqual([
      [0, 0],
      [MINUTE, 1],
      [2 * MINUTE, 2],
      [2 * MINUTE + 5 * SECOND, 0],
    ]);
    expect(await counterValue(name, "error")).toBe(2);
    expect(await counterValue(name, "ok")).toBe(2);
    await scheduler.stop(0);
  });

  it("counts a synchronous throw the same way", async () => {
    const { clock, scheduler } = setup();
    scheduler.register(
      job({
        atBoot: true,
        run: () => {
          throw new Error("sync");
        },
      }),
    );
    scheduler.start();
    await clock.flush();
    expect(scheduler.status()[0]).toMatchObject({ outcome: "error", failures: 1 });
    await scheduler.stop(0);
  });
});

describe("Scheduler: keyed jobs", () => {
  it("runs each key on its own timer", async () => {
    const { clock, scheduler, since } = setup();
    const rec = recorder(clock);
    const handle = scheduler.register(
      job({ run: rec.run, atBoot: true, keys: async () => ["a", "b"], concurrency: 2 }),
    );
    scheduler.start();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key).sort()).toEqual(["a", "b"]);
    await clock.advance(10 * SECOND);
    handle.wake({ key: "a" });
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a", "b", "a"]);
    // a's backstop restarted from its wake run; b's did not.
    await clock.advance(50 * SECOND);
    expect(rec.runs.at(-1)?.ctx.key).toBe("b");
    expect(since(rec.runs.at(-1)?.at ?? 0)).toBe(MINUTE);
    await clock.advance(10 * SECOND);
    expect(rec.runs.at(-1)?.ctx.key).toBe("a");
    await scheduler.stop(0);
  });

  it("lists the keys again every backstop: a new key runs at once, a gone one stops", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    let keys = ["a", "b"];
    scheduler.register(job({ run: rec.run, every: 10 * MINUTE, keys: async () => keys }));
    scheduler.start();
    await clock.flush();
    expect(rec.runs).toHaveLength(0);
    keys = ["a", "c"];
    await clock.advance(10 * MINUTE);
    // a and b reached their first backstop together with the listing; c is new.
    const keysRun = rec.runs.map((r) => r.ctx.key);
    expect(keysRun).toContain("c");
    const status = scheduler.status().map((s) => s.key);
    expect(status).not.toContain("b");
    expect(status.sort()).toEqual(["a", "c"]);
    await scheduler.stop(0);
  });

  it("holds keys in flight to concurrency, oldest due first", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    scheduler.register(
      job({ run: rec.run, atBoot: true, keys: async () => ["a", "b", "c"], concurrency: 2 }),
    );
    scheduler.start();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a", "b"]);
    rec.finish();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a", "b", "c"]);
    expect(rec.maxInFlight).toBe(2);
    rec.finish();
    rec.finish();
    await scheduler.stop(0);
  });

  it("with concurrency Infinity, starts every key at its own time, none waiting on another", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    const keys = Array.from({ length: 50 }, (_, i) => `k${i}`);
    scheduler.register(
      job({ run: rec.run, atBoot: true, keys: async () => keys, concurrency: Infinity }),
    );
    scheduler.start();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(keys);
    expect(rec.maxInFlight).toBe(50);
    for (const _ of keys) rec.finish();
    await scheduler.stop(0);
  });

  it("drops a key a listing removed while it waited for capacity, without running it", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    let keys = ["a", "b"];
    scheduler.register(job({ run: rec.run, atBoot: true, keys: async () => keys, concurrency: 1 }));
    scheduler.start();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a"]);
    keys = ["a"];
    await clock.advance(MINUTE);
    rec.finish();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a"]);
    expect(scheduler.status().map((s) => s.key)).toEqual(["a"]);
    await scheduler.stop(0);
  });

  it("gives a woken key no listing named a slot of its own", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    const handle = scheduler.register(job({ run: rec.run, keys: async () => ["a"] }));
    scheduler.start();
    await clock.flush();
    handle.wake({ key: "new" });
    await clock.flush();
    expect(rec.runs.map((r) => [r.ctx.key, r.ctx.reason])).toEqual([["new", "wake"]]);
    await scheduler.stop(0);
  });

  it("refuses a key on a job that is not keyed", () => {
    const { scheduler } = setup();
    const handle = scheduler.register(job({ run: async () => {} }));
    expect(() => handle.wake({ key: "a" })).toThrow(TypeError);
  });

  it("keeps its keys when a listing throws", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    let fail = false;
    scheduler.register(
      job({
        run: rec.run,
        keys: async () => {
          if (fail) throw new Error("store down");
          return ["a"];
        },
      }),
    );
    scheduler.start();
    await clock.flush();
    fail = true;
    await clock.advance(3 * MINUTE);
    expect(rec.runs.map((r) => r.ctx.key)).toEqual(["a", "a", "a"]);
    await scheduler.stop(0);
  });
});

describe("Scheduler: atBoot", () => {
  it("runs at once with reason boot for atBoot true", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, atBoot: true }));
    scheduler.start();
    await clock.flush();
    expect(rec.runs.map((r) => r.ctx.reason)).toEqual(["boot"]);
    await scheduler.stop(0);
  });

  it("delays the first run by delayMs plus a share of spreadMs", async () => {
    for (const [random, at] of [
      [0, 5 * SECOND],
      [0.5, 10 * SECOND],
    ] as const) {
      const { clock, scheduler, since } = setup(random);
      const rec = recorder(clock);
      scheduler.register(
        job({ run: rec.run, atBoot: { delayMs: 5 * SECOND, spreadMs: 10 * SECOND } }),
      );
      scheduler.start();
      await clock.advance(at - 1);
      expect(rec.runs).toHaveLength(0);
      await clock.advance(1);
      expect(rec.runs.map((r) => [since(r.at), r.ctx.reason])).toEqual([[at, "boot"]]);
      await scheduler.stop(0);
    }
  });

  it("starts a job registered after start() from its registration", async () => {
    const { clock, scheduler, since } = setup();
    scheduler.start();
    await clock.advance(30 * SECOND);
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, atBoot: { delayMs: 5 * SECOND } }));
    await clock.advance(5 * SECOND);
    expect(rec.runs.map((r) => since(r.at))).toEqual([35 * SECOND]);
    await scheduler.stop(0);
  });

  it("runs nothing before start()", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock);
    scheduler.register(job({ run: rec.run, atBoot: true }));
    await clock.advance(10 * MINUTE);
    expect(rec.runs).toHaveLength(0);
    scheduler.start();
    await clock.flush();
    expect(rec.runs).toHaveLength(1);
    await scheduler.stop(0);
  });
});

describe("Scheduler: cancel", () => {
  it("aborts the run in flight, resolves once it settles, and frees the name", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    const name = uniqueName("cancel");
    const handle = scheduler.register(job({ name, run: rec.run, atBoot: true }));
    scheduler.start();
    await clock.flush();
    let cancelled = false;
    const cancelling = handle.cancel().then(() => {
      cancelled = true;
    });
    expect(handle.cancel()).toBe(handle.cancel());
    expect(rec.runs[0]?.ctx.signal.reason).toBeInstanceOf(JobCancelledError);
    await clock.advance(MINUTE);
    expect(cancelled).toBe(false);
    expect(() => scheduler.register(job({ name, run: rec.run }))).toThrow();
    rec.finish();
    await cancelling;
    await clock.advance(10 * MINUTE);
    expect(rec.runs).toHaveLength(1);
    expect(() => scheduler.register(job({ name, run: async () => {} }))).not.toThrow();
    await scheduler.stop(0);
  });
});

describe("Scheduler: stop", () => {
  it("refuses new runs, aborts the run in flight, and waits for it to settle", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    const handle = scheduler.register(job({ run: rec.run, atBoot: true }));
    scheduler.start();
    await clock.flush();
    let stopped = false;
    const stopping = scheduler.stop(30 * SECOND).then(() => {
      stopped = true;
    });
    expect(rec.runs[0]?.ctx.signal.reason).toBeInstanceOf(SchedulerStoppedError);
    handle.wake();
    await clock.advance(10 * SECOND);
    expect(stopped).toBe(false);
    rec.finish();
    await stopping;
    await clock.advance(10 * MINUTE);
    expect(rec.runs).toHaveLength(1);
    expect(scheduler.status()[0]?.nextAt).toBeNull();
  });

  it("gives up waiting after the grace", async () => {
    const { clock, scheduler } = setup();
    const rec = recorder(clock, { hold: true });
    scheduler.register(job({ run: rec.run, atBoot: true }));
    scheduler.start();
    await clock.flush();
    let stopped = false;
    const stopping = scheduler.stop(30 * SECOND).then(() => {
      stopped = true;
    });
    await clock.advance(30 * SECOND - 1);
    expect(stopped).toBe(false);
    await clock.advance(1);
    await stopping;
    expect(stopped).toBe(true);
  });

  it("refuses to register after stop, and start() after stop runs nothing", async () => {
    const { clock, scheduler } = setup();
    await scheduler.stop(0);
    expect(() => scheduler.register(job({ run: async () => {} }))).toThrow();
    scheduler.start();
    await clock.advance(MINUTE);
    expect(scheduler.status()).toEqual([]);
  });
});

describe("Scheduler: register", () => {
  it("refuses a name already registered", () => {
    const { scheduler } = setup();
    const name = uniqueName("dup");
    scheduler.register(job({ name, run: async () => {} }));
    expect(() => scheduler.register(job({ name, run: async () => {} }))).toThrow(
      /already registered/,
    );
  });

  it("refuses a job whose rules cannot be kept", () => {
    const { scheduler } = setup();
    const run = async () => {};
    for (const bad of [
      { every: MIN_RUN_GAP_MS - 1 },
      { deadlineMs: 0 },
      { jitter: 1 },
      { jitter: -0.1 },
      { concurrency: 2 },
      { keys: async () => [], concurrency: 0 },
      { keys: async () => [], concurrency: 1.5 },
      { atBoot: { delayMs: -1 } },
    ]) {
      expect(() => scheduler.register(job({ run, ...bad }))).toThrow(RangeError);
    }
  });
});

describe("Scheduler: status and metrics", () => {
  it("reports each slot, exclusive as declared, and records every run", async () => {
    const { clock, scheduler, t0 } = setup();
    const name = uniqueName("metrics");
    scheduler.register(job({ name, exclusive: true, atBoot: true, run: async () => {} }));
    scheduler.start();
    await clock.flush();
    expect(scheduler.status()).toEqual([
      {
        name,
        exclusive: true,
        running: false,
        lastStart: t0,
        lastEnd: t0,
        outcome: "ok",
        failures: 0,
        nextAt: t0 + MINUTE,
      },
    ]);
    expect(await counterValue(name, "ok")).toBe(1);
    const duration = (await jobDurationSeconds.get()).values.find(
      (v) => v.labels.job === name && v.metricName === "nb_job_duration_seconds_count",
    );
    expect(duration?.value).toBe(1);
    const success = (await jobLastSuccessTimestamp.get()).values.find((v) => v.labels.job === name);
    expect(success?.value).toBe(t0 / 1000);
    await scheduler.stop(0);
  });

  it("exports every outcome of a job at 0 from its registration, before any run", async () => {
    const { scheduler } = setup();
    const name = uniqueName("zeroed");
    scheduler.register(job({ name, keys: async () => ["ws_a", "ws_b"], run: async () => {} }));
    // Not started: nothing has run, and every outcome is already a series.
    expect(await seriesOf(name)).toEqual({ ok: 0, error: 0, deadline: 0, not_owner: 0 });
    expect(Object.keys(await seriesOf(name)).sort()).toEqual([...JOB_OUTCOMES].sort());
    // A key never becomes a label: still one series per outcome.
    const { values } = await jobRunsTotal.get();
    for (const v of values.filter((x) => x.labels.job === name)) {
      expect(Object.keys(v.labels).sort()).toEqual(["job", "outcome"]);
    }
    await scheduler.stop(0);
  });

  it("counts the first run of an outcome as an increase from 0", async () => {
    const { clock, scheduler } = setup();
    const name = uniqueName("first-error");
    scheduler.register(
      job({
        name,
        atBoot: true,
        run: async () => {
          throw new Error("boom");
        },
      }),
    );
    expect(await seriesOf(name)).toEqual({ ok: 0, error: 0, deadline: 0, not_owner: 0 });
    scheduler.start();
    await clock.flush();
    expect(await seriesOf(name)).toEqual({ ok: 0, error: 1, deadline: 0, not_owner: 0 });
    await scheduler.stop(0);
  });

  it("exports nothing for a job that is never registered", async () => {
    const { scheduler } = setup();
    const registered = uniqueName("registered");
    const skipped = uniqueName("skipped");
    scheduler.register(job({ name: registered, run: async () => {} }));
    expect(Object.keys(await seriesOf(registered))).toHaveLength(JOB_OUTCOMES.length);
    expect(await seriesOf(skipped)).toEqual({});
    await scheduler.stop(0);
  });
});
