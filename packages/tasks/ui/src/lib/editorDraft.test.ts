/**
 * The editor sends create a whole definition, update only what changed (null
 * to clear what can be cleared), and a test run the draft as an inline run.
 */
import { describe, expect, test } from "bun:test";
import type { TaskDetail } from "../types.ts";
import {
  createArgs,
  draftFromDetail,
  emptyDraft,
  scheduleArg,
  testRunArgs,
  updateArgs,
} from "./editorDraft.ts";

const DETAIL: TaskDetail = {
  id: "research",
  name: "Research",
  body: "Research {{company}}",
  scheduleHuman: "Daily",
  schedule: { cron: "0 8 * * *", timezone: "UTC" },
  enabled: true,
  runCount: 0,
  consecutiveErrors: 0,
  createdAt: "",
  updatedAt: "",
  inputSchema: {
    type: "object",
    properties: { company: { type: "string" } },
    required: ["company"],
    additionalProperties: false,
  },
  outputSchema: { type: "object" },
  allowedTools: ["web__*"],
  maxIterations: 10,
};

describe("createArgs", () => {
  test("refuses a draft with no name, prompt or tools, naming each", () => {
    expect(createArgs(emptyDraft()).problems).toEqual([
      "Give the task a name.",
      "Say what the task should do.",
      "Name the tools its runs may use, or tick All tools.",
    ]);
  });

  test("an empty tools field is a problem, never every tool; All tools sends `*`", () => {
    const d = { ...emptyDraft(), name: "Digest", prompt: "Summarize" };
    expect(createArgs(d)).toEqual({
      problems: ["Name the tools its runs may use, or tick All tools."],
    });
    expect(createArgs({ ...d, allowedTools: " , " }).args).toBeUndefined();
    expect(createArgs({ ...d, allTools: true }).args?.manifest).toMatchObject({
      allowedTools: ["*"],
    });
    // The field is ignored while All tools is ticked, and kept for unticking.
    expect(
      createArgs({ ...d, allTools: true, allowedTools: "gmail__*" }).args?.manifest,
    ).toMatchObject({ allowedTools: ["*"] });
    expect(testRunArgs(d, undefined).args).toBeUndefined();
  });

  test("builds the manifest and body", () => {
    const d = {
      ...emptyDraft(),
      name: "Digest",
      prompt: "Summarize",
      trigger: "schedule" as const,
      schedule: { type: "interval" as const, intervalMs: 3_600_000 },
      allowedTools: "gmail__*, files__read",
      maxRunDurationSec: "60",
    };
    expect(createArgs(d).args).toEqual({
      manifest: {
        name: "Digest",
        enabled: true,
        schedule: { intervalMs: 3_600_000 },
        allowedTools: ["gmail__*", "files__read"],
        maxRunDurationMs: 60_000,
      },
      body: "Summarize",
    });
  });

  test("a time limit of 30 minutes is sent as written: the ceiling is the host's", () => {
    const d = {
      ...emptyDraft(),
      name: "Digest",
      prompt: "Summarize",
      allTools: true,
      maxRunDurationSec: "1800",
    };
    expect(createArgs(d).args?.manifest).toMatchObject({ maxRunDurationMs: 1_800_000 });
  });

  test("an event trigger builds its match and ceiling", () => {
    const d = {
      ...emptyDraft(),
      name: "Triage",
      prompt: "Triage it",
      allTools: true,
      trigger: "event" as const,
      event: {
        source: "mail",
        name: "mail.*",
        level: "" as const,
        debounceSec: "",
        maxFiresPerHour: "6",
      },
    };
    expect(createArgs(d).args?.manifest).toMatchObject({
      schedule: { match: { source: "mail", name: "mail.*" }, maxFiresPerHour: 6 },
    });
  });

  test("a picked cron goes out as `cron`, with its timezone", () => {
    const d = {
      ...emptyDraft(),
      name: "Morning",
      prompt: "Summarize",
      allTools: true,
      trigger: "schedule" as const,
      schedule: {
        type: "cron" as const,
        expression: "0 8 * * 1-5",
        timezone: "Pacific/Honolulu",
      },
    };
    expect(createArgs(d).args?.manifest).toMatchObject({
      schedule: { cron: "0 8 * * 1-5", timezone: "Pacific/Honolulu" },
    });
  });
});

describe("scheduleArg", () => {
  test("each kind goes out as exactly its own written form", () => {
    expect(scheduleArg({ type: "cron", expression: "0 8 * * *" })).toEqual({
      cron: "0 8 * * *",
      timezone: "UTC",
    });
    expect(
      scheduleArg({ type: "once", at: "2030-01-01T00:00:00.000Z", timezone: "Europe/Berlin" }),
    ).toEqual({ at: "2030-01-01T00:00:00.000Z" });
    expect(scheduleArg({ type: "interval", intervalMs: 60_000 })).toEqual({ intervalMs: 60_000 });
  });
});

describe("draftFromDetail", () => {
  test("reads each written schedule form", () => {
    expect(draftFromDetail(DETAIL).schedule).toEqual({
      type: "cron",
      expression: "0 8 * * *",
      timezone: "UTC",
    });
    const once = draftFromDetail({ ...DETAIL, schedule: { at: "2030-01-01T00:00:00Z" } });
    expect(once.schedule).toEqual({ type: "once", at: "2030-01-01T00:00:00Z" });
    const event = draftFromDetail({
      ...DETAIL,
      schedule: { match: { source: "mail", level: "urgent" }, debounceMs: 5000 },
    });
    expect(event.trigger).toBe("event");
    expect(event.event).toMatchObject({ source: "mail", level: "urgent", debounceSec: "5" });
    expect(draftFromDetail({ ...DETAIL, schedule: undefined }).trigger).toBe("manual");
  });
});

describe("updateArgs", () => {
  test("an unchanged form sends only its tools, and no body", () => {
    const d = draftFromDetail(DETAIL);
    expect(updateArgs("research", d, d).args).toEqual({
      taskId: "research",
      manifest: { allowedTools: ["web__*"] },
    });
  });

  test("every edit states its tools, so the host records the run consent again", () => {
    const d = draftFromDetail(DETAIL);
    expect(
      updateArgs("research", d, { ...d, prompt: "Research {{company}} briefly" }).args,
    ).toEqual({
      taskId: "research",
      manifest: { allowedTools: ["web__*"] },
      body: "Research {{company}} briefly",
    });
    const every = draftFromDetail({ ...DETAIL, allowedTools: ["*"] });
    expect(every).toMatchObject({ allTools: true, allowedTools: "" });
    expect(updateArgs("research", every, { ...every, description: "x" }).args?.manifest).toEqual({
      allowedTools: ["*"],
      description: "x",
    });
  });

  test("sends the changed fields, and null for cleared ones", () => {
    const original = draftFromDetail(DETAIL);
    const edited = {
      ...original,
      prompt: "Research {{company}} deeply",
      trigger: "manual" as const,
      outputJson: "",
      allTools: true,
      maxIterations: "20",
    };
    expect(updateArgs("research", original, edited).args).toEqual({
      taskId: "research",
      manifest: {
        outputSchema: null,
        allowedTools: ["*"],
        schedule: null,
        maxIterations: 20,
      },
      body: "Research {{company}} deeply",
    });
  });
});

describe("testRunArgs", () => {
  test("runs the draft inline with its input, without its trigger", () => {
    const d = draftFromDetail(DETAIL);
    expect(testRunArgs(d, { company: "Acme" }).args).toEqual({
      definition: {
        body: "Research {{company}}",
        manifest: {
          inputSchema: DETAIL.inputSchema,
          outputSchema: DETAIL.outputSchema,
          allowedTools: ["web__*"],
          maxIterations: 10,
        },
      },
      input: { company: "Acme" },
    });
  });

  test("carries the stored task's reasoning depth, which the form does not edit", () => {
    const d = draftFromDetail({ ...DETAIL, thinkingEffort: "low" });
    const manifest = testRunArgs(d, { company: "Acme" }).args?.definition as {
      manifest: Record<string, unknown>;
    };
    expect(manifest.manifest.thinkingEffort).toBe("low");
    expect(updateArgs("research", d, { ...d, name: "Renamed" }).args?.manifest).toEqual({
      allowedTools: ["web__*"],
    });
  });

  test("reports what is wrong instead of running", () => {
    const d = { ...emptyDraft(), prompt: "x", allTools: true, outputJson: "{nope" };
    expect(testRunArgs(d, undefined).problems[0]).toContain("output schema is not valid JSON");
  });
});
