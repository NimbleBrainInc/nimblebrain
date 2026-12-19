/**
 * Run labels in the tasks plugin (`packages/tasks/`): a definition's label mapping is checked
 * against the contract's bounds when it is saved (create, update's merged definition, an inline
 * one-off), and each run's work spec carries `task`, `batch` for a batch run, and each mapped
 * input property its input gives.
 * Calls go through the server's own dispatch (`callTool`), in process.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "../../../packages/tasks/src/server.ts";
import { Store } from "../../../packages/tasks/src/store.ts";

const WS = "ws_labels1labels1";
const OWNER = "usr_labels";
const NOW = "2031-03-01T00:00:00.000Z";
const UNTIL = "2031-03-02T00:00:00.000Z";

let dir: string;
let store: Store;
let token = 1;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tasks-labels-"));
  store = new Store(dir);
  token = 1;
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field in assertions
type Answer = Record<string, any>;
type Result = { isError?: boolean; structuredContent?: Answer; content: Array<{ text: string }> };

async function call(
  tool: string,
  args: Record<string, unknown>,
  principal: "host" | "person" = "person",
): Promise<Result> {
  const ctx = {
    principal,
    workspaceId: WS,
    ...(principal === "person" ? { ownerId: OWNER } : {}),
    now: NOW,
  };
  return (await callTool({ store }, tool, args, ctx)) as Result;
}

async function ok(
  tool: string,
  args: Record<string, unknown>,
  principal: "host" | "person" = "person",
): Promise<Answer> {
  const r = await call(tool, args, principal);
  if (r.isError) throw new Error(`${tool}: ${r.content[0]?.text}`);
  return r.structuredContent as Answer;
}

async function refusal(tool: string, args: Record<string, unknown>): Promise<string> {
  const r = await call(tool, args);
  expect(r.isError).toBe(true);
  const body = JSON.parse(r.content[0]?.text ?? "{}") as { code: string; error: string };
  expect(body.code).toBe("invalid_input");
  return body.error;
}

const ID = { type: "string", minLength: 1, maxLength: 64 };
const INPUT_SCHEMA = {
  type: "object",
  properties: { leadId: ID, campaignId: ID, note: { type: "string" } },
  required: ["leadId"],
};

function manifest(extra: Record<string, unknown> = {}) {
  return {
    name: "Lead follow-up",
    allowedTools: ["*"],
    inputSchema: INPUT_SCHEMA,
    labels: { lead: "leadId", campaign: "campaignId" },
    ...extra,
  };
}

/** Every run the host would begin now: each occurrence `due` lists, begun with a fresh token. */
async function beginAll(): Promise<Answer[]> {
  const due = await ok("due", { until: UNTIL }, "host");
  const answers: Answer[] = [];
  for (const occ of due.occurrences as Array<{ ref: string }>) {
    answers.push(await ok("begin_run", { ref: occ.ref, token: token++ }, "host"));
  }
  return answers.filter((a) => a.decision === "run");
}

describe("a definition's label mapping is checked when it is saved", () => {
  test("a mapping onto bounded string properties is saved and read back", async () => {
    const out = await ok("create", { manifest: manifest(), body: "b" });
    expect(out.task.labels).toEqual({ lead: "leadId", campaign: "campaignId" });
    const status = await ok("status", { taskId: out.task.id });
    expect(status.task.labels).toEqual({ lead: "leadId", campaign: "campaignId" });
  });

  test("each refusal reason answers invalid_input and saves nothing", async () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["a key out of the key bounds", { labels: { Lead: "leadId" } }, /labels/],
      // A computed key, so the literal holds an own `__proto__` rather than setting a prototype.
      ["a key starting with an underscore", { labels: { ["__proto__"]: "leadId" } }, /labels/],
      ["a reserved key", { labels: { task: "leadId" } }, /set on every run/],
      ["the other reserved key", { labels: { batch: "leadId" } }, /set on every run/],
      ["a property the input schema lacks", { labels: { lead: "leadKey" } }, /not a top-level/],
      [
        "no input schema",
        { labels: { lead: "leadId" }, inputSchema: undefined },
        /not a top-level/,
      ],
      [
        "a property that is not a string",
        {
          labels: { lead: "n" },
          inputSchema: { type: "object", properties: { n: { type: "integer" } } },
        },
        /whose schema must be/,
      ],
      ["a string with no minLength", { labels: { note: "note" } }, /whose schema must be/],
      [
        "a string longer than a label value",
        {
          labels: { lead: "leadId" },
          inputSchema: {
            type: "object",
            properties: { leadId: { type: "string", minLength: 1, maxLength: 257 } },
          },
        },
        /whose schema must be/,
      ],
      [
        "a string with no maxLength",
        {
          labels: { lead: "leadId" },
          inputSchema: { type: "object", properties: { leadId: { type: "string", minLength: 1 } } },
        },
        /whose schema must be/,
      ],
    ];
    for (const [what, extra, why] of cases) {
      const m = manifest(extra);
      if ("inputSchema" in extra && extra.inputSchema === undefined) delete m.inputSchema;
      expect({ what, error: await refusal("create", { manifest: m, body: "b" }) }).toEqual({
        what,
        error: expect.stringMatching(why),
      });
    }
    const listed = await ok("list", { kind: "all" });
    expect(listed.tasks).toEqual([]);
  });

  test("more mapped keys than the door leaves after task and batch is refused", async () => {
    const properties = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`p${i}`, ID]));
    const labels = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`k${i}`, `p${i}`]));
    const inputSchema = { type: "object", properties };
    // The schema caps the map at 6; the plugin's own check states the same count.
    await refusal("create", { manifest: manifest({ inputSchema, labels }), body: "b" });
    const six = Object.fromEntries(Object.entries(labels).slice(0, 6));
    await ok("create", { manifest: manifest({ inputSchema, labels: six }), body: "b" });
  });

  test("update validates the merged definition, and null clears the mapping", async () => {
    const { task } = await ok("create", { manifest: manifest(), body: "b" });
    // Dropping the mapped property from the input schema leaves the saved mapping unbounded.
    const narrowed = { type: "object", properties: { leadId: ID } };
    const error = await refusal("update", {
      taskId: task.id,
      manifest: { inputSchema: narrowed },
    });
    expect(error).toMatch(/campaignId/);
    await refusal("update", { taskId: task.id, manifest: { inputSchema: null } });
    await refusal("update", { taskId: task.id, manifest: { labels: { task: "leadId" } } });
    const cleared = await ok("update", { taskId: task.id, manifest: { labels: null } });
    expect(cleared.task.labels).toBeUndefined();
    await ok("update", { taskId: task.id, manifest: { inputSchema: null } });
  });

  test("an inline definition is checked the same way", async () => {
    await refusal("run", {
      definition: { body: "b", manifest: { allowedTools: ["*"], labels: { lead: "leadId" } } },
    });
  });
});

describe("each run's work spec carries its labels", () => {
  test("task and each mapped property the input gives; an absent optional one gives none", async () => {
    const { task } = await ok("create", { manifest: manifest(), body: "b" });
    await ok("run", { taskId: task.id, input: { leadId: "lead-7", note: "never a label" } });
    const [run] = await beginAll();
    expect(run?.work.labels).toEqual({ task: task.id, lead: "lead-7" });
  });

  test("a key an object's prototype also names is carried as the run's own label", async () => {
    const { task } = await ok("create", {
      manifest: manifest({ labels: { constructor: "leadId" } }),
      body: "b",
    });
    await ok("run", { taskId: task.id, input: { leadId: "lead-7" } });
    const [run] = await beginAll();
    expect(run?.work.labels).toEqual({ task: task.id, constructor: "lead-7" });
    expect(Object.hasOwn(run?.work.labels, "constructor")).toBe(true);
  });

  test("a batch run carries batch; a run outside a batch does not", async () => {
    const { task } = await ok("create", { manifest: manifest(), body: "b" });
    const batch = await ok("run_batch", {
      taskId: task.id,
      items: [{ leadId: "a", campaignId: "c-1" }],
      concurrency: 1,
    });
    const [run] = await beginAll();
    expect(run?.work.labels).toEqual({
      task: task.id,
      batch: batch.batch.id,
      lead: "a",
      campaign: "c-1",
    });
    const plain = await ok("create", {
      manifest: { name: "Plain", allowedTools: ["*"] },
      body: "b",
    });
    await ok("run", { taskId: plain.task.id });
    const [alone] = await beginAll();
    expect(alone?.work.labels).toEqual({ task: plain.task.id });
  });
});
