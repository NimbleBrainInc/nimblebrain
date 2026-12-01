import { afterEach, describe, expect, it } from "bun:test";
import { metricsRegistry, registerJobNextRunGauge } from "../../../src/api/metrics.ts";
import { reportJobs } from "../../../src/scheduling/report.ts";
import type { JobStatus } from "../../../src/scheduling/types.ts";

const T = Date.UTC(2026, 0, 1);

function slot(over: Partial<JobStatus> & { name: string }): JobStatus {
  return {
    exclusive: false,
    running: false,
    lastStart: null,
    lastEnd: null,
    outcome: null,
    failures: 0,
    nextAt: null,
    ...over,
  };
}

async function nextRunSeries(): Promise<Record<string, number>> {
  const metric = await metricsRegistry.getSingleMetric("nb_job_next_run_timestamp")?.get();
  const out: Record<string, number> = {};
  for (const v of metric?.values ?? []) out[String(v.labels.job)] = v.value;
  return out;
}

describe("nb_job_next_run_timestamp", () => {
  afterEach(() => registerJobNextRunGauge(() => []));

  it("answers each job's earliest planned run across its slots, in epoch seconds", async () => {
    registerJobNextRunGauge(() => [
      slot({ name: "solo", nextAt: T + 60_000 }),
      slot({ name: "keyed", key: "ws_aaaaaaaaaaaaaaaa", nextAt: T + 300_000 }),
      slot({ name: "keyed", key: "ws_bbbbbbbbbbbbbbbb", nextAt: T + 120_000 }),
    ]);
    expect(await nextRunSeries()).toEqual({
      solo: (T + 60_000) / 1000,
      keyed: (T + 120_000) / 1000,
    });
  });

  it("has no series for a job with no planned run, and is labelled by job name only", async () => {
    registerJobNextRunGauge(() => [
      slot({ name: "running", running: true, nextAt: null }),
      slot({ name: "keyed", key: "ws_aaaaaaaaaaaaaaaa", nextAt: T }),
    ]);
    expect(await nextRunSeries()).toEqual({ keyed: T / 1000 });
    const text = await metricsRegistry.getSingleMetricAsString("nb_job_next_run_timestamp");
    expect(text).not.toContain("ws_");
  });
});

describe("reportJobs", () => {
  it("keeps the key, for the admin-only status scope", () => {
    const [report] = reportJobs([slot({ name: "keyed", key: "ws_aaaaaaaaaaaaaaaa", nextAt: T })]);
    expect(report?.key).toBe("ws_aaaaaaaaaaaaaaaa");
    expect(report?.nextAt).toBe(new Date(T).toISOString());
  });
});
