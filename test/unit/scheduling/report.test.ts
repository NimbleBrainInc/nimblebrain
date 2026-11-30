import { describe, expect, it } from "bun:test";
import { summarizeJobs } from "../../../src/scheduling/report.ts";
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

describe("summarizeJobs", () => {
  const statuses: JobStatus[] = [
    slot({ name: "solo", exclusive: true, lastEnd: T, outcome: "ok", nextAt: T + 60_000 }),
    slot({
      name: "keyed",
      key: "ws_aaaaaaaaaaaaaaaa",
      lastEnd: T + 5_000,
      outcome: "ok",
      nextAt: T + 30_000,
    }),
    slot({
      name: "keyed",
      key: "ws_bbbbbbbbbbbbbbbb",
      lastEnd: T + 1_000,
      outcome: "deadline",
      failures: 2,
      nextAt: T + 9_000,
    }),
    slot({
      name: "keyed",
      key: "ws_cccccccccccccccc",
      running: true,
      lastEnd: T + 2_000,
      outcome: "error",
      failures: 1,
    }),
    slot({ name: "keyed", key: "ws_dddddddddddddddd" }),
  ];

  it("folds each job's slots into one entry: counts, the worst outcome, the oldest last run, the earliest next", () => {
    expect(summarizeJobs(statuses)).toEqual([
      {
        name: "solo",
        exclusive: true,
        keyed: false,
        slots: 1,
        running: 0,
        worstOutcome: "ok",
        failing: 0,
        oldestLastEnd: new Date(T).toISOString(),
        earliestNextAt: new Date(T + 60_000).toISOString(),
      },
      {
        name: "keyed",
        exclusive: false,
        keyed: true,
        slots: 4,
        running: 1,
        worstOutcome: "deadline",
        failing: 2,
        oldestLastEnd: new Date(T + 1_000).toISOString(),
        earliestNextAt: new Date(T + 9_000).toISOString(),
      },
    ]);
  });

  it("names no key", () => {
    const body = JSON.stringify(summarizeJobs(statuses));
    expect(body).not.toContain("ws_");
    expect(body).not.toContain('"key"');
  });
});
