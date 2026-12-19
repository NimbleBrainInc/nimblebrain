import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TSchema, Type } from "@sinclair/typebox";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import ts from "typescript";
import type { ContractSource } from "../../../contracts/scripts/contract-source.ts";
import { emit } from "../../../contracts/scripts/emit-contracts.ts";
import { emitTypes, tsType, typeName } from "../../../contracts/scripts/emit-types.ts";
import {
  LABEL_KEY_PATTERN,
  MAX_LABEL_KEY_LENGTH,
  MAX_LABEL_VALUE_LENGTH,
  MAX_RUN_LABELS,
} from "../../../src/runtime/labels.ts";

const ROOT = resolve(import.meta.dir, "../../..");

interface ToolEntry {
  visibility: string;
  unattended?: string;
  consent?: { scope: string; subject: string; statedTools: string };
  annotations?: Record<string, boolean>;
  loads?: string[];
  input: { $ref: string };
  output: { $ref: string };
}

interface Document {
  $id: string;
  contract: string;
  version: string;
  cardinality: string;
  tools: Record<string, ToolEntry>;
  errors: {
    public: Array<{ code: string; meaning: string }>;
    private: Array<{ code: string; meaning: string }>;
  };
  $defs: Record<string, Record<string, unknown>>;
}

const read = (path: string) => JSON.parse(readFileSync(resolve(ROOT, path), "utf-8")) as Document;

const DOCUMENTS = {
  conversations: read("schemas/contracts/conversations/v1/contract.json"),
  tasks: read("schemas/contracts/tasks/v1/contract.json"),
  files: read("schemas/contracts/files/v1/contract.json"),
  datasets: read("schemas/contracts/datasets/v1/contract.json"),
};

const SHARED_DEFS = ["notice", "occurrence", "run_labels", "run_outcome", "work_spec"];
/** Every schema a document shares: the tasks contract's, and the conversations contract's id grammar and event. */
const SHARED_REFS = [...SHARED_DEFS, "conversation_id", "event"];

function compiler() {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  return ajv;
}

/** Every `$ref` value in a JSON value. */
function refsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(refsOf);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === "$ref" && typeof v === "string" ? [v] : refsOf(v),
  );
}

describe.each(Object.entries(DOCUMENTS))("the %s contract document", (_name, doc) => {
  test("compiles whole in Ajv 2020, and each $defs entry resolves by its URL", () => {
    const ajv = compiler();
    expect(() => ajv.compile(doc)).not.toThrow();
    for (const key of Object.keys(doc.$defs)) {
      expect(ajv.getSchema(`${doc.$id}#/$defs/${key}`)).toBeFunction();
    }
  });

  test("every tool's $ref names its object schema; only a private one refers to shared $defs", () => {
    for (const [tool, entry] of Object.entries(doc.tools)) {
      for (const kind of ["input", "output"] as const) {
        expect(entry[kind].$ref).toBe(`#/$defs/${tool}_${kind}`);
        const schema = doc.$defs[`${tool}_${kind}`];
        expect(schema?.type).toBe("object");
        expect(JSON.stringify(schema)).not.toContain('"$defs"');
        if (entry.visibility === "public") expect(refsOf(schema)).toEqual([]);
        for (const ref of refsOf(schema)) {
          const name = ref.replace("#/$defs/", "");
          expect(SHARED_REFS).toContain(name);
          expect(doc.$defs[name]).toBeDefined();
        }
      }
    }
    for (const name of SHARED_REFS) {
      if (doc.$defs[name]) expect(refsOf(doc.$defs[name])).toEqual([]);
    }
  });

  test("every tool states its visibility, every public tool its unattended marking, and no private tool one", () => {
    for (const [tool, entry] of Object.entries(doc.tools)) {
      expect(["public", "private"]).toContain(entry.visibility);
      if (entry.visibility === "private") expect(entry.unattended, tool).toBeUndefined();
      else expect(["allowed", "refused"], tool).toContain(entry.unattended);
    }
  });

  test("every public tool states its annotations, and no private one", () => {
    for (const [tool, entry] of Object.entries(doc.tools)) {
      if (entry.visibility !== "public") {
        expect(entry.annotations, tool).toBeUndefined();
        continue;
      }
      expect(typeof entry.annotations?.readOnlyHint, tool).toBe("boolean");
      if (entry.annotations?.readOnlyHint === false) {
        expect(typeof entry.annotations.destructiveHint, tool).toBe("boolean");
      }
    }
  });

  test("a consent marking sits only on a public tool refused to unattended runs", () => {
    for (const entry of Object.values(doc.tools)) {
      if (entry.consent === undefined) continue;
      expect(Object.keys(entry.consent).sort()).toEqual(["scope", "statedTools", "subject"]);
      expect(entry.consent.scope).toBe("definition");
      expect(entry.visibility).toBe("public");
      expect(entry.unattended).toBe("refused");
    }
  });

  test("a loads marking names every files:// URI a public tool takes, and only datasets has one", () => {
    const marked = Object.entries(doc.tools).flatMap(([tool, { loads }]) =>
      loads ? [[tool, loads]] : [],
    );
    expect(marked).toEqual(
      doc.contract === "ai.nimblebrain.datasets"
        ? [
            ["describe", ["/file"]],
            ["query", ["/tables/*/file"]],
            ["chart", ["/tables/*/file"]],
          ]
        : [],
    );
  });

  test("every private input is closed at every level it defines, and carries no version", () => {
    const open = (node: unknown, at: string): string[] => {
      if (Array.isArray(node)) return node.flatMap((n, i) => open(n, `${at}/${i}`));
      if (node === null || typeof node !== "object") return [];
      const obj = node as Record<string, unknown>;
      const here = obj.type === "object" && obj.additionalProperties !== false ? [at || "/"] : [];
      return [...here, ...Object.entries(obj).flatMap(([k, v]) => open(v, `${at}/${k}`))];
    };
    for (const [tool, entry] of Object.entries(doc.tools)) {
      if (entry.visibility !== "private") continue;
      const input = doc.$defs[`${tool}_input`];
      expect({ tool, open: open(input, "") }).toEqual({ tool, open: [] });
      expect(Object.keys((input?.properties ?? {}) as object), tool).not.toContain("version");
    }
  });

  test("serves the workspace purge: private delete_workspace({}) answering removed counts", () => {
    expect(doc.tools.delete_workspace?.visibility).toBe("private");
    const ajv = compiler();
    ajv.addSchema(doc);
    const at = (key: string) => {
      const v = ajv.getSchema(`${doc.$id}#/$defs/${key}`);
      if (!v) throw new Error(`no ${key}`);
      return v;
    };
    expect(at("delete_workspace_input")({})).toBe(true);
    expect(at("delete_workspace_input")({ ownerId: "u" })).toBe(false);
    const removed = doc.$defs.delete_workspace_output?.properties as Record<string, unknown>;
    expect(Object.keys(removed)).toEqual(["removed"]);
    const kinds = (removed.removed as { properties: Record<string, { type: string }> }).properties;
    expect(Object.keys(kinds).length).toBeGreaterThan(0);
    const zero = Object.fromEntries(Object.keys(kinds).map((k) => [k, 0]));
    const output = at("delete_workspace_output");
    expect(output({ removed: zero })).toBe(true);
    for (const [kind, schema] of Object.entries(kinds)) {
      expect({ kind, type: schema.type }).toEqual({ kind, type: "integer" });
      expect(output({ removed: { ...zero, [kind]: -1 } })).toBe(false);
      expect(output({ removed: { ...zero, [kind]: ["id"] } })).toBe(false);
    }
  });

  test("lists quota_exceeded among its public and its private errors, when it keeps records", () => {
    // What the datasets contract holds is a cache: it makes room instead of refusing.
    if (doc.contract === "ai.nimblebrain.datasets") return;
    expect(doc.errors.public.map((e) => e.code)).toContain("quota_exceeded");
    expect(doc.errors.private.map((e) => e.code)).toContain("quota_exceeded");
  });

  test("states no error text: code is the API", () => {
    for (const error of [...doc.errors.public, ...doc.errors.private]) {
      expect(Object.keys(error).sort()).toEqual(["code", "meaning"]);
    }
  });

  test("writes every regex pattern without \\u escapes, so Go's RE2 compiles it", () => {
    const bad = (node: unknown, at: string): string[] => {
      if (Array.isArray(node)) return node.flatMap((n, i) => bad(n, `${at}/${i}`));
      if (node === null || typeof node !== "object") return [];
      const obj = node as Record<string, unknown>;
      const here: string[] = [];
      if (typeof obj.pattern === "string" && obj.pattern.includes("\\u")) {
        here.push(`${at}/pattern: ${obj.pattern}`);
      }
      if (obj.patternProperties !== null && typeof obj.patternProperties === "object") {
        for (const key of Object.keys(obj.patternProperties)) {
          if (key.includes("\\u")) here.push(`${at}/patternProperties/${key}`);
        }
      }
      return [...here, ...Object.entries(obj).flatMap(([k, v]) => bad(v, `${at}/${k}`))];
    };
    expect(bad(doc, ""), "use \\xHH escapes instead of \\u (Go's RE2 rejects \\u)").toEqual([]);
  });
});

describe("the conversations contract document", () => {
  const doc = DOCUMENTS.conversations;
  const ajv = compiler();
  ajv.addSchema(doc);
  const schema = (key: string) => {
    const v = ajv.getSchema(`${doc.$id}#/$defs/${key}`);
    if (!v) throw new Error(`no ${key}`);
    return v;
  };
  const event = { ts: "2030-01-01T00:00:00.000Z", type: "user.message" };

  test("create takes its first events and answers the last seq they took", () => {
    const input = schema("create_input");
    expect(input({})).toBe(true);
    expect(input({ events: [event] })).toBe(true);
    expect(input({ events: [{ type: "user.message" }] })).toBe(false);
    const conversation = {
      id: "conv_0123456789abcdef",
      createdAt: event.ts,
      updatedAt: event.ts,
      title: null,
      lastModel: null,
    };
    expect(schema("create_output")({ conversation, lastSeq: 1 })).toBe(true);
    expect(schema("create_output")({ conversation })).toBe(false);
    expect(schema("create_output")({ conversation, lastSeq: -1 })).toBe(false);
  });

  test("append_events takes an optional expectedSeq, and seq_conflict is a private error", () => {
    const input = schema("append_events_input");
    expect(input({ id: "conv_0123456789abcdef", events: [event] })).toBe(true);
    expect(input({ id: "conv_0123456789abcdef", events: [event], expectedSeq: 0 })).toBe(true);
    expect(input({ id: "conv_0123456789abcdef", events: [], expectedSeq: -1 })).toBe(false);
    expect(input({ id: "conv_0123456789abcdef", events: [], expectedSeq: 1.5 })).toBe(false);
    expect(doc.errors.private.map((e) => e.code)).toContain("seq_conflict");
    expect(doc.errors.public.map((e) => e.code)).not.toContain("seq_conflict");
  });
});

describe("the tasks contract document", () => {
  const doc = DOCUMENTS.tasks;
  const ajv = compiler();
  ajv.compile(doc);
  const schema = (key: string) => {
    const validate = ajv.getSchema(`${doc.$id}#/$defs/${key}`);
    if (!validate) throw new Error(`no $defs entry ${key}`);
    return validate;
  };
  const names = (keep: (t: ToolEntry) => boolean) =>
    Object.entries(doc.tools)
      .filter(([, t]) => keep(t))
      .map(([name]) => name)
      .sort();

  test("names the contract and states its own URL", () => {
    expect(doc.contract).toBe("ai.nimblebrain.tasks");
    expect(doc.$id).toBe("https://schemas.nimblebrain.ai/contracts/tasks/v1/contract.json");
    expect(doc.version).toBe("1.0");
    expect(doc.cardinality).toBe("singleton");
  });

  test("emits its shared schemas as named $defs", () => {
    for (const name of SHARED_DEFS) expect(doc.$defs[name]).toBeObject();
    expect(doc.$defs.begin_run_output).toMatchObject({ type: "object" });
    expect(refsOf(doc.$defs.end_run_input)).toEqual(["#/$defs/run_outcome"]);
  });

  test("lets an unattended run read, and refuses every tool that authors, starts or stops work", () => {
    const pub = (u: string) => names((t) => t.visibility === "public" && t.unattended === u);
    expect(pub("allowed")).toEqual([
      "batch",
      "batches",
      "list",
      "run_result",
      "runs",
      "stats",
      "status",
      "upcoming",
    ]);
    expect(pub("refused")).toEqual([
      "batch_control",
      "cancel",
      "create",
      "delete",
      "run",
      "run_batch",
      "update",
    ]);
  });

  test("annotates the reads read-only, and says which writes destroy", () => {
    const hint = (h: string, v: boolean) => names((t) => t.annotations?.[h] === v);
    expect(hint("readOnlyHint", true)).toEqual([
      "batch",
      "batches",
      "list",
      "run_result",
      "runs",
      "stats",
      "status",
      "upcoming",
    ]);
    expect(hint("destructiveHint", false)).toEqual(["create", "run", "run_batch"]);
    expect(hint("destructiveHint", true)).toEqual(["batch_control", "cancel", "delete", "update"]);
  });

  test("marks consent on the tools that save a definition, read at pointers their schemas hold", () => {
    expect(names((t) => t.consent !== undefined)).toEqual(["create", "run", "run_batch", "update"]);
    /** The property schema a pointer names, walking `properties`. */
    const at = (schema: unknown, pointer: string) =>
      pointer
        .slice(1)
        .split("/")
        .reduce<Record<string, unknown> | undefined>(
          (node, key) =>
            (node?.properties as Record<string, Record<string, unknown>> | undefined)?.[key],
          schema as Record<string, unknown>,
        );
    for (const tool of names((t) => t.consent !== undefined)) {
      const consent = doc.tools[tool]?.consent as NonNullable<ToolEntry["consent"]>;
      const output = doc.$defs[`${tool}_output`];
      expect(at(output, consent.subject)?.type, tool).toBe("string");
      expect(at(doc.$defs[`${tool}_input`], consent.statedTools)?.type, tool).toBe("array");
    }
    expect(doc.tools.create?.consent).toEqual({
      scope: "definition",
      subject: "/task/id",
      statedTools: "/manifest/allowedTools",
    });
    expect(doc.tools.run?.consent?.statedTools).toBe("/definition/manifest/allowedTools");
  });

  test("a saved definition's result names its id and tools; a run by id names none", () => {
    const task = {
      id: "task_1",
      name: "T",
      enabled: true,
      body: "Go.",
      allowedTools: ["*"],
    };
    expect(schema("create_output")({ task })).toBe(true);
    const { allowedTools: _tools, ...untooled } = task;
    expect(schema("create_output")({ task: untooled })).toBe(false);
    expect(schema("run_output")({ runId: "run_1", taskId: "task_1" })).toBe(true);
    const inline = { id: "oneoff_1", allowedTools: ["files__*"] };
    expect(schema("run_output")({ runId: "run_1", taskId: "oneoff_1", task: inline })).toBe(true);
  });

  test('allowedTools is required on every definition, and ["*"] is one', () => {
    const create = schema("create_input");
    expect(create({ manifest: { name: "N", allowedTools: ["*"] }, body: "Go." })).toBe(true);
    expect(create({ manifest: { name: "N" }, body: "Go." })).toBe(false);
    expect(create({ manifest: { name: "N", allowedTools: [] }, body: "Go." })).toBe(false);
    const run = schema("run_input");
    expect(run({ definition: { manifest: { allowedTools: ["*"] }, body: "Go." } })).toBe(true);
    expect(run({ definition: { body: "Go." } })).toBe(false);
    expect(run({ definition: { manifest: {}, body: "Go." } })).toBe(false);
    const update = schema("update_input");
    expect(update({ taskId: "t", manifest: { allowedTools: ["files__*"] } })).toBe(true);
    expect(update({ taskId: "t", manifest: { allowedTools: null } })).toBe(false);
    expect(update({ taskId: "t", manifest: { name: "Renamed" } })).toBe(true);
    expect(
      create({ manifest: { name: "N", allowedTools: ["*"], kind: "oneoff" }, body: "Go." }),
    ).toBe(false);
  });

  test("bounds a definition's name, description and body, and caps only from below", () => {
    const create = schema("create_input");
    const make = (manifest: object, body = "Go.") => ({
      manifest: { name: "N", allowedTools: ["*"], ...manifest },
      body,
    });
    expect(create(make({ name: "n".repeat(200) }))).toBe(true);
    expect(create(make({ name: "n".repeat(201) }))).toBe(false);
    expect(create(make({ description: "d".repeat(2000) }))).toBe(true);
    expect(create(make({ description: "d".repeat(2001) }))).toBe(false);
    expect(create(make({}, "b".repeat(65536)))).toBe(true);
    expect(create(make({}, "b".repeat(65537)))).toBe(false);
    for (const cap of ["maxIterations", "maxInputTokens", "maxRunDurationMs"]) {
      expect(create(make({ [cap]: 1 }))).toBe(true);
      expect(create(make({ [cap]: 10_000_000 }))).toBe(true);
      expect(create(make({ [cap]: 0 }))).toBe(false);
    }
  });

  test("runs filters on execution and verdict, never on a label", () => {
    const input = schema("runs_input");
    expect(input({ execution: "incomplete", verdict: "fail" })).toBe(true);
    expect(input({ execution: "running" })).toBe(false);
    expect(input({ label: "Needs review" })).toBe(false);
  });

  test("has the private tools of the run flow", () => {
    expect(names((t) => t.visibility === "private")).toEqual([
      "begin_run",
      "delete_runs",
      "delete_workspace",
      "due",
      "end_run",
      "offer_event",
      "record_delivery",
    ]);
  });

  test("no private input carries a version: it travels in the host context", () => {
    for (const tool of names((t) => t.visibility === "private")) {
      const props = (doc.$defs[`${tool}_input`]?.properties ?? {}) as Record<string, unknown>;
      expect({ tool, version: "version" in props }).toEqual({ tool, version: false });
    }
    const due = schema("due_input");
    const at = "2026-01-01T09:00:00.000Z";
    expect(due({ until: at })).toBe(true);
    expect(due({ version: "1.0", until: at })).toBe(false);
  });

  test("no private input takes a now: every call is judged at its context's", () => {
    const at = "2026-01-01T09:00:00.000Z";
    expect(schema("due_input")({ now: at, until: at })).toBe(false);
    for (const tool of names((t) => t.visibility === "private")) {
      const props = (doc.$defs[`${tool}_input`]?.properties ?? {}) as Record<string, unknown>;
      expect({ tool, now: "now" in props }).toEqual({ tool, now: false });
    }
  });

  test("due answers occurrences that name no owner and the runs to cancel, closed", () => {
    const due = schema("due_output");
    const page = {
      occurrences: [{ key: "k", ref: "r" }],
      cancel: ["run_1"],
      nextCursor: null,
      nextAt: null,
    };
    expect(due(page)).toBe(true);
    expect(due({ ...page, nextAt: "2026-01-01T09:00:00.000Z" })).toBe(true);
    const { nextAt: _nextAt, ...withoutNextAt } = page;
    expect(due(withoutNextAt)).toBe(false);
    const { cancel: _cancel, ...withoutCancel } = page;
    expect(due(withoutCancel)).toBe(false);
    expect(due({ ...page, occurrences: [{ key: "k", ref: "r", ownerId: "u" }] })).toBe(false);
    expect(due({ ...page, more: true })).toBe(false);
    const cancel = Array.from({ length: 1000 }, (_, i) => `run_${i}`);
    expect(due({ ...page, cancel })).toBe(true);
    expect(due({ ...page, cancel: [...cancel, "run_1000"] })).toBe(false);
  });

  test("every private output is closed", () => {
    const removed = { tasks: 0, runs: 0, batches: 0 };
    expect(schema("delete_workspace_output")({ removed })).toBe(true);
    expect(schema("delete_workspace_output")({ removed, extra: 1 })).toBe(false);
    expect(schema("delete_workspace_output")({ removed: { ...removed, keys: 0 } })).toBe(false);
  });

  test("begin_run answers a skip, or a run with its id, its task's id and owner beside the work", () => {
    const output = schema("begin_run_output");
    expect(output({ decision: "skip", reason: "disabled" })).toBe(true);
    const interrupted = { runId: "run_1", token: 2 };
    const notice = { id: "n1", title: "Run lost", body: "", level: "attention" };
    expect(output({ decision: "skip", reason: "lost", interrupted, notices: [notice] })).toBe(true);
    expect(output({ decision: "skip", reason: "x", grant: "g" })).toBe(false);
    const work = { kind: "agent", prompt: "Summarize.", allowedTools: ["*"] };
    const run = { decision: "run", runId: "run_1", taskId: "task_1", ownerId: "usr_1", work };
    expect(output(run)).toBe(true);
    const { taskId: _taskId, ...withoutTask } = run;
    expect(output(withoutTask)).toBe(false);
    const { ownerId: _ownerId, ...withoutOwner } = run;
    expect(output(withoutOwner)).toBe(false);
    expect(output({ ...run, ownerId: "" })).toBe(false);
    const { allowedTools: _allowed, ...untooled } = work;
    expect(output({ ...run, work: untooled })).toBe(false);
    const begin = schema("begin_run_input");
    expect(begin({ ref: "r", token: 1 })).toBe(true);
    expect(begin({ ref: "r", attempt: 1, token: 1 })).toBe(false);
    expect(output({ ...run, work: { ...work, kind: "call" } })).toBe(false);
    expect(output({ ...run, work: { ...work, extra: 1 } })).toBe(false);
    expect(output({ ...run, work: { ...work, runId: "run_1" } })).toBe(false);
    expect(output({ ...run, grant: "g" })).toBe(false);
    const account = { id: "a", unit: "usd", remaining: -1 };
    expect(output({ ...run, work: { ...work, spendAccounts: [account] } })).toBe(false);
  });

  test("states the run labels bounds the host's door holds every run to", () => {
    const labels = doc.$defs.run_labels as Record<string, unknown>;
    expect(labels.maxProperties).toBe(MAX_RUN_LABELS);
    expect(labels.propertyNames).toEqual({
      minLength: 1,
      maxLength: MAX_LABEL_KEY_LENGTH,
      pattern: LABEL_KEY_PATTERN.source,
    });
    expect(labels.additionalProperties).toEqual({
      type: "string",
      minLength: 1,
      maxLength: MAX_LABEL_VALUE_LENGTH,
    });
    const { description: _, ...bounds } = labels;
    const workLabels = (
      doc.$defs.work_spec as { oneOf: Array<{ properties: Record<string, unknown> }> }
    ).oneOf[0]?.properties.labels as Record<string, unknown>;
    const { description: __, ...workBounds } = workLabels;
    expect(workBounds).toEqual(bounds);
  });

  test("the work spec's labels hold to the door's bounds", () => {
    const work = schema("work_spec");
    const spec = { kind: "agent", prompt: "p", allowedTools: ["*"] };
    const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "v"]));
    expect(work({ ...spec, labels: { task: "task_1", batch: "batch_1", lead: "l-1" } })).toBe(true);
    expect(work({ ...spec, labels: eight })).toBe(true);
    expect(work({ ...spec, labels: { ...eight, k8: "v" } })).toBe(false);
    expect(work({ ...spec, labels: { Lead: "x" } })).toBe(false);
    expect(work({ ...spec, labels: { ["k".repeat(65)]: "x" } })).toBe(false);
    expect(work({ ...spec, labels: { lead: "" } })).toBe(false);
    expect(work({ ...spec, labels: { lead: "v".repeat(257) } })).toBe(false);
    expect(work({ ...spec, labels: { lead: 1 } })).toBe(false);
  });

  test("a definition maps at most the labels the door leaves after task and batch", () => {
    const create = schema("create_input");
    const make = (labels: unknown) => ({
      manifest: { name: "n", allowedTools: ["*"], labels },
      body: "b",
    });
    const six = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`k${i}`, `p${i}`]));
    expect(create(make({ lead: "leadId" }))).toBe(true);
    expect(create(make(six))).toBe(true);
    expect(create(make({ ...six, k6: "p6" }))).toBe(false);
    expect(create(make({ "Bad Key": "p" }))).toBe(false);
    expect(create(make({ lead: "" }))).toBe(false);
    expect(schema("update_input")({ taskId: "t", manifest: { labels: null } })).toBe(true);
  });

  test("bounds the work spec's prompt, skills and outputSchema, and an offered event's text", () => {
    const work = schema("work_spec");
    const spec = { kind: "agent", prompt: "p", allowedTools: ["*"] };
    expect(work({ ...spec, prompt: "p".repeat(65536) })).toBe(true);
    expect(work({ ...spec, prompt: "p".repeat(65537) })).toBe(false);
    expect(work({ ...spec, skills: ["s".repeat(256)] })).toBe(true);
    expect(work({ ...spec, skills: ["s".repeat(257)] })).toBe(false);
    expect(work({ ...spec, skills: ["a", "b", "c", "d", "e", "f"] })).toBe(false);
    expect(JSON.stringify(doc.$defs.work_spec)).toContain(
      "at most 65536 bytes of compact UTF-8 JSON",
    );
    const offer = schema("offer_event_input");
    const event = {
      id: "e1",
      source: "s",
      name: "n",
      level: "info",
      title: "t",
      receivedAt: "2026-01-01T09:00:00.000Z",
    };
    expect(offer({ taskId: "t", event })).toBe(true);
    for (const field of ["title", "subject", "body"]) {
      expect(offer({ taskId: "t", event: { ...event, [field]: "x".repeat(8000) } })).toBe(true);
      expect({
        field,
        ok: offer({ taskId: "t", event: { ...event, [field]: "x".repeat(8001) } }),
      }).toEqual({ field, ok: false });
    }
  });

  describe("the outcome", () => {
    const outcome = schema("run_outcome");
    const base = {
      startedAt: "2026-01-01T09:00:00.000Z",
      endedAt: "2026-01-01T09:01:00.000Z",
      output: "done",
      stopReason: "complete",
      usage: { inputTokens: 10, outputTokens: 5 },
      costUsd: 0.01,
      toolCalls: [{ name: "files__write", ok: true, ms: 12 }],
      filesWritten: [{ uri: "files://f1", name: "report.md" }],
    };

    test("takes the core alone, and refuses a field it does not define", () => {
      expect(outcome(base)).toBe(true);
      expect(outcome({ ...base, stopReason: "paused" })).toBe(false);
      expect(outcome({ ...base, startedAt: "today" })).toBe(false);
      const withInput = { ...base, toolCalls: [{ name: "x", ok: true, ms: 1, input: {} }] };
      expect(outcome(withInput)).toBe(false);
      const held = { ...base, toolCalls: [{ name: "x", ok: false, ms: 1, held: true }] };
      expect(outcome(held)).toBe(false);
      const reason = (errorReason: string) => ({
        ...base,
        toolCalls: [{ name: "x", ok: false, ms: 1, errorReason }],
      });
      expect(outcome(reason("bad_input"))).toBe(true);
      expect(outcome(reason("workspace_access_denied"))).toBe(false);
    });

    test("requires an error with error, other and not_started, and refuses one with complete", () => {
      const error = { code: "interrupted", transient: true };
      for (const stopReason of ["error", "other", "not_started"]) {
        expect(outcome({ ...base, stopReason })).toBe(false);
        expect(outcome({ ...base, stopReason, error })).toBe(true);
      }
      expect(outcome({ ...base, error })).toBe(false);
      expect(outcome({ ...base, stopReason: "cancelled" })).toBe(true);
    });

    test("pairs wrapUpLimit with complete and the spend fields with spend_limit", () => {
      expect(outcome({ ...base, wrapUpLimit: "max_iterations" })).toBe(true);
      expect(outcome({ ...base, stopReason: "timeout", wrapUpLimit: "max_iterations" })).toBe(
        false,
      );
      const spend = { spendAccountId: "a", spendStop: "exhausted" };
      expect(outcome({ ...base, stopReason: "spend_limit", ...spend })).toBe(true);
      expect(outcome({ ...base, ...spend })).toBe(false);
      expect(outcome({ ...base, stopReason: "timeout", spendStop: "reserved" })).toBe(false);
      const refused = { code: "spend_limit", transient: false };
      const notStarted = { ...base, stopReason: "not_started", error: refused };
      expect(outcome(notStarted)).toBe(true);
      expect(outcome({ ...notStarted, ...spend })).toBe(true);
      const other = { code: "consent_missing", transient: false };
      expect(outcome({ ...notStarted, error: other, ...spend })).toBe(false);
    });

    describe("its tool usage", () => {
      const row = {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "3",
        cost: { amount: "0.0042", unit: "USD" },
        entries: 3,
        unpricedEntries: 0,
      };
      const usage = (rows: unknown[]) => ({ ...base, toolUsage: rows });

      test("takes rows within the usage report's bounds, at most 64, with or without a cost", () => {
        expect(outcome(usage([row]))).toBe(true);
        const { cost: _, ...unpriced } = row;
        expect(outcome(usage([{ ...unpriced, entries: 2, unpricedEntries: 2 }]))).toBe(true);
        expect(outcome(usage(Array.from({ length: 64 }, () => row)))).toBe(true);
        expect(outcome(usage(Array.from({ length: 65 }, () => row)))).toBe(false);
        expect(outcome(usage([]))).toBe(true);
      });

      test("refuses a bad decimal, a unit or currency it does not know, and any other field", () => {
        for (const quantity of ["-1", "1e3", ".5", "01", "1.", "1".repeat(33)]) {
          expect({ quantity, ok: outcome(usage([{ ...row, quantity }])) }).toEqual({
            quantity,
            ok: false,
          });
        }
        expect(outcome(usage([{ ...row, cost: { amount: "0,5", unit: "USD" } }]))).toBe(false);
        expect(outcome(usage([{ ...row, unit: "credit" }]))).toBe(false);
        expect(outcome(usage([{ ...row, cost: { amount: "1", unit: "usd" } }]))).toBe(false);
        expect(outcome(usage([{ ...row, meter: "Search Request" }]))).toBe(false);
        expect(outcome(usage([{ ...row, server: "" }]))).toBe(false);
        expect(outcome(usage([{ ...row, status: "final" }]))).toBe(false);
        expect(outcome(usage([{ ...row, entries: 0 }]))).toBe(false);
        const { entries: _, ...noEntries } = row;
        expect(outcome(usage([noEntries]))).toBe(false);
      });

      test("states the usage report schema's bounds", () => {
        const report = JSON.parse(
          readFileSync(resolve(ROOT, "schemas/usage/v1/usage.schema.json"), "utf-8"),
        ) as {
          $defs: {
            decimal: Record<string, unknown>;
            item: { properties: Record<string, Record<string, unknown>> };
          };
        };
        const item = report.$defs.item.properties;
        const toolUsage = (
          doc.$defs.run_outcome as {
            properties: { toolUsage: { maxItems: number; items: Record<string, unknown> } };
          }
        ).properties.toolUsage;
        expect(toolUsage.maxItems).toBe(64);
        const props = toolUsage.items.properties as Record<string, Record<string, unknown>>;
        const bounds = (schema: Record<string, unknown> | undefined) => ({
          maxLength: schema?.maxLength,
          pattern: schema?.pattern,
        });
        const decimal = bounds(report.$defs.decimal);
        expect(bounds(props.quantity)).toEqual(decimal);
        const cost = props.cost?.properties as Record<string, Record<string, unknown>>;
        expect(bounds(cost.amount)).toEqual(decimal);
        expect(cost.unit?.pattern).toBe(
          (item.cost?.properties as Record<string, Record<string, unknown>> | undefined)?.unit
            ?.pattern,
        );
        expect(props.unit?.enum).toEqual(item.unit?.enum);
        expect(bounds(props.meter)).toEqual(bounds(item.meter));
      });
    });
  });

  test("end_run takes the outcome by reference and answers closed notices", () => {
    expect(refsOf(doc.$defs.end_run_input)).toEqual(["#/$defs/run_outcome"]);
    const output = schema("end_run_output");
    const notice = { id: "n1", title: "Run failed", body: "", level: "attention" };
    expect(output({ notices: [notice] })).toBe(true);
    expect(output({ notices: [{ ...notice, link: "ui://tasks/panel" }] })).toBe(false);
  });

  test("runs pages by an opaque cursor, as list does", () => {
    const input = schema("runs_input");
    expect(input({ cursor: "opaque", limit: 20 })).toBe(true);
    expect(input({ before: "2026-01-01T00:00:00Z" })).toBe(false);
    for (const tool of ["list", "runs"]) {
      const properties = doc.$defs[`${tool}_output`]?.properties as Record<string, unknown>;
      expect(properties.nextCursor).toBeDefined();
      expect(doc.$defs[`${tool}_output`]?.required).toContain("nextCursor");
    }
  });

  test("a schedule is exactly one of its forms, and a cron names its timezone", () => {
    const create = schema("create_input");
    const make = (s: object) => ({
      manifest: { name: "Daily", schedule: s, allowedTools: ["*"] },
      body: "Go.",
    });
    expect(create(make({ cron: "0 7 * * 1-5", timezone: "Pacific/Honolulu" }))).toBe(true);
    expect(create(make({ cron: "0 7 * * 1-5" }))).toBe(false);
    expect(create(make({ at: "2026-01-01T09:00:00Z" }))).toBe(true);
    expect(create(make({ at: "tomorrow" }))).toBe(false);
    expect(create(make({ intervalMs: 60000 }))).toBe(true);
    expect(create(make({ match: { source: "mail" } }))).toBe(true);
    expect(create(make({ intervalMs: 60000, at: "2026-01-01T09:00:00Z" }))).toBe(false);
    expect(create(make({}))).toBe(false);
  });

  test("a read returns the schedule as one open object", () => {
    const status = schema("status_output");
    const task = {
      id: "t",
      name: "T",
      enabled: true,
      body: "Go.",
      allowedTools: ["*"],
    };
    const read = (schedule: object) => status({ task: { ...task, schedule }, recentRuns: [] });
    expect(read({ cron: "0 7 * * *", timezone: "UTC" })).toBe(true);
    expect(read({ intervalMs: 60000, rrule: "FREQ=DAILY" })).toBe(true);
    expect(doc.$defs.status_output && JSON.stringify(doc.$defs.status_output)).not.toContain(
      '"oneOf"',
    );
  });

  test("a public output types a value from a set as a string, so a new value still reads", () => {
    const run = { id: "run_1", taskId: "t", execution: "paused", label: "Paused", startedAt: "a" };
    expect(schema("runs_output")({ runs: [run], nextCursor: null })).toBe(true);
    const enumTyped = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(enumTyped);
      if (value === null || typeof value !== "object") return false;
      const node = value as Record<string, unknown>;
      if (node.type === "string" && "enum" in node) return true;
      return Object.values(node).some(enumTyped);
    };
    for (const tool of names((t) => t.visibility === "public")) {
      expect(enumTyped(doc.$defs[`${tool}_output`])).toBe(false);
    }
  });

  test("a public output needs only its core", () => {
    const run = { id: "run_1", taskId: "t", execution: "completed" };
    const ended = { ...run, startedAt: "a", completedAt: "b" };
    const runs = schema("runs_output");
    expect(runs({ runs: [ended], nextCursor: null })).toBe(true);
    expect(runs({ runs: [ended] })).toBe(false);
    expect(runs({ runs: [run], nextCursor: null })).toBe(false);
    const queued = { ...run, execution: "queued" };
    expect(runs({ runs: [queued], nextCursor: "opaque" })).toBe(true);
    expect(schema("run_output")({ runId: "run_1", taskId: "t" })).toBe(true);
    expect(schema("run_output")({ runId: "run_1" })).toBe(false);
    const task = {
      id: "t",
      name: "T",
      enabled: true,
      body: "Go.",
      allowedTools: ["*"],
    };
    expect(schema("create_output")({ task })).toBe(true);
    const counts = Object.fromEntries(
      ["pending", "queued", "running", "pass", "fail", "uncertain"]
        .concat(["not_assessed", "failed", "skipped", "cancelled"])
        .map((k) => [k, 0]),
    );
    const batch = { id: "b", taskId: "t", state: "running", counts };
    expect(schema("batch_output")({ batch })).toBe(true);
  });

  test("no tool carries run consent, a grant or a revision", () => {
    const text = JSON.stringify(doc.$defs);
    for (const word of ['"grant"', '"revision"', "store_grant", "grant_stale"]) {
      expect(text).not.toContain(word);
    }
    expect(Object.keys(doc.tools)).not.toContain("store_grant");
  });
});

describe("the files contract document", () => {
  const doc = DOCUMENTS.files;
  const ajv = compiler();
  ajv.compile(doc);
  const schema = (key: string) => {
    const validate = ajv.getSchema(`${doc.$id}#/$defs/${key}`);
    if (!validate) throw new Error(`no $defs entry ${key}`);
    return validate;
  };
  const names = (keep: (t: ToolEntry) => boolean) =>
    Object.entries(doc.tools)
      .filter(([, t]) => keep(t))
      .map(([name]) => name)
      .sort();
  const file = {
    id: "fl_0123456789abcdef01234567",
    filename: "report.pdf",
    mimeType: "application/pdf",
    size: 1024,
    tags: [],
    source: "chat",
    kind: "document",
    conversationId: null,
    runId: null,
    createdAt: "2026-01-01T09:00:00.000Z",
    description: null,
    folderId: null,
  };
  const uri = `files://${file.id}`;

  test("names the contract and states its own URL", () => {
    expect(doc.contract).toBe("ai.nimblebrain.files");
    expect(doc.$id).toBe("https://schemas.nimblebrain.ai/contracts/files/v1/contract.json");
    expect(doc.version).toBe("1.0");
    expect(doc.cardinality).toBe("singleton");
  });

  test("keeps today's public tool names, with read_pdf_pages folded into read", () => {
    expect(names((t) => t.visibility === "public")).toEqual([
      "create",
      "create_folder",
      "delete",
      "delete_folder",
      "info",
      "list",
      "move",
      "read",
      "search",
      "tag",
      "update_folder",
    ]);
    expect(doc.tools.read_pdf_pages).toBeUndefined();
  });

  test("lets an unattended run reach every public tool, as today, and no private one", () => {
    expect(names((t) => t.visibility === "public" && t.unattended !== "allowed")).toEqual([]);
    expect(names((t) => t.visibility === "private")).toEqual([
      "begin_upload",
      "complete_upload",
      "delete_workspace",
      "resolve",
    ]);
    expect(names((t) => t.consent !== undefined)).toEqual([]);
  });

  test("annotates every public tool, and no private one", () => {
    const hint = (h: string, v: boolean) => names((t) => t.annotations?.[h] === v);
    expect(hint("readOnlyHint", true)).toEqual(["info", "list", "read", "search"]);
    expect(hint("destructiveHint", true)).toEqual([
      "delete",
      "delete_folder",
      "move",
      "tag",
      "update_folder",
    ]);
    expect(hint("destructiveHint", false)).toEqual(["create", "create_folder"]);
    expect(hint("idempotentHint", false)).toEqual(["create"]);
    for (const [tool, entry] of Object.entries(doc.tools)) {
      if (entry.visibility === "public") expect(entry.annotations, tool).toBeObject();
      else expect(entry.annotations, tool).toBeUndefined();
    }
  });

  test("every private input is closed and carries no version", () => {
    for (const tool of names((t) => t.visibility === "private")) {
      const input = doc.$defs[`${tool}_input`];
      expect(Object.keys((input?.properties ?? {}) as object)).not.toContain("version");
      expect(input?.additionalProperties).toBe(false);
    }
    const ws = schema("delete_workspace_input");
    expect(ws({})).toBe(true);
    expect(ws({ version: "1.0" })).toBe(false);
    expect(ws({ ownerId: "u" })).toBe(false);
  });

  const at = "2026-01-01T09:05:00.000Z";

  test("begin_upload takes a declared body and a door, and answers an upload URL", () => {
    const input = schema("begin_upload_input");
    const call = {
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 1024,
      source: "chat",
    };
    expect(input(call)).toBe(true);
    expect(input({ ...call, folder: "Reports", tags: ["q3"] })).toBe(true);
    expect(input({ ...call, conversationId: "conv_1" })).toBe(false);
    expect(input({ ...call, runId: "run_1" })).toBe(false);
    expect(input({ ...call, source: "agent" })).toBe(false);
    expect(input({ ...call, size: -1 })).toBe(false);
    expect(input({ ...call, ownerId: "u" })).toBe(false);
    const { size: _size, ...noSize } = call;
    expect(input(noSize)).toBe(false);
    const output = schema("begin_upload_output");
    const answer = {
      uploadId: "up_1",
      url: "http://127.0.0.1:41234/u/opaque-token",
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      expiresAt: at,
    };
    expect(output(answer)).toBe(true);
    expect(output({ ...answer, maxBytes: 1024 })).toBe(false);
    const withHeader = (name: string, value: string) => ({ ...answer, headers: { [name]: value } });
    expect(output(withHeader("x-amz-meta-a", "v\tw"))).toBe(true);
    expect(output(withHeader("bad name", "v"))).toBe(false);
    expect(output(withHeader("x-a:b", "v"))).toBe(false);
    expect(output(withHeader("x-a", "v\r\nInjected: 1"))).toBe(false);
    expect(output(withHeader("x-a", "v\u0000"))).toBe(false);
    expect(output(withHeader("x-a", "v".repeat(1025)))).toBe(false);
    expect(output({ ...answer, url: "https://store.example/obj?sig=x" })).toBe(true);
    expect(output({ ...answer, url: "file:///tmp/x" })).toBe(false);
    expect(output({ ...answer, method: "POST" })).toBe(false);
    expect(output({ ...answer, expiresAt: "soon" })).toBe(false);
    expect(output({ ...answer, path: "/var/files/x" })).toBe(false);
  });

  test("complete_upload takes the upload id and answers the record, as create does", () => {
    const input = schema("complete_upload_input");
    expect(input({ uploadId: "up_1" })).toBe(true);
    expect(input({})).toBe(false);
    expect(input({ uploadId: "up_1", size: 1 })).toBe(false);
    const output = schema("complete_upload_output");
    expect(output({ file })).toBe(true);
    expect(output({ uri, file })).toBe(false);
    expect(output({ file, url: "https://store.example/x" })).toBe(false);
    expect(schema("create_output")({ file })).toBe(true);
    const shape = (key: string) => {
      const def = doc.$defs[key] as { properties: Record<string, unknown>; required: string[] };
      return { properties: Object.keys(def.properties), required: def.required };
    };
    expect(shape("create_output")).toEqual(shape("complete_upload_output"));
    expect(doc.$defs.create_output?.properties).toEqual(
      doc.$defs.complete_upload_output?.properties,
    );
  });

  test("a file record states every field, null when it has nothing to say", () => {
    const record = doc.$defs.info_output as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect([...record.required].sort()).toEqual(Object.keys(record.properties).sort());
    expect(Object.keys(record.properties)).not.toContain("ownerId");
    expect(Object.keys(record.properties)).not.toContain("workspaceId");
    for (const field of Object.keys(file)) {
      const { [field]: _gone, ...without } = file as Record<string, unknown>;
      expect(schema("info_output")(without), field).toBe(false);
    }
    for (const field of ["conversationId", "runId", "description", "folderId"]) {
      expect(schema("info_output")({ ...file, [field]: null }), field).toBe(true);
    }
  });

  test("a record carries its kind as an open string", () => {
    expect(schema("info_output")({ ...file, kind: "spreadsheet" })).toBe(true);
    expect(schema("info_output")({ ...file, kind: 1 })).toBe(false);
    const kind = doc.$defs.info_output?.properties as Record<string, { description?: string }>;
    for (const value of ["image", "font", "data", "document", "other"]) {
      expect(kind.kind?.description).toContain(value);
    }
  });

  test("the top level is null in inputs and outputs, never an id", () => {
    expect(schema("move_input")({ ids: [file.id], folderId: null })).toBe(true);
    expect(schema("list_input")({ folderId: null })).toBe(true);
    expect(schema("create_folder_input")({ manifest: { name: "A", parentId: null } })).toBe(true);
    expect(schema("update_folder_input")({ id: "fd_1", manifest: { parentId: null } })).toBe(true);
    expect(schema("info_output")({ ...file, folderId: null })).toBe(true);
    expect(JSON.stringify(doc)).not.toContain("root");
  });

  test("filenames, descriptions, tags and folder names are bounded", () => {
    const create = schema("create_input");
    const make = (manifest: Record<string, unknown>) =>
      create({ manifest: { filename: "a.txt", mimeType: "text/plain", ...manifest }, body: "" });
    expect(make({ filename: "a".repeat(255) })).toBe(true);
    expect(make({ filename: "a".repeat(256) })).toBe(false);
    expect(make({ filename: "" })).toBe(false);
    expect(make({ filename: "a\nb.txt" })).toBe(false);
    expect(make({ filename: "a\u007fb.txt" })).toBe(false);
    expect(make({ filename: "a\u0000b.txt" })).toBe(false);
    expect(make({ filename: "résumé ✓.txt" })).toBe(true);
    expect(make({ description: "d".repeat(2000) })).toBe(true);
    expect(make({ description: "d".repeat(2001) })).toBe(false);
    expect(make({ tags: Array.from({ length: 50 }, (_, i) => `t${i}`) })).toBe(true);
    expect(make({ tags: Array.from({ length: 51 }, (_, i) => `t${i}`) })).toBe(false);
    expect(make({ tags: ["t".repeat(64)] })).toBe(true);
    expect(make({ tags: ["t".repeat(65)] })).toBe(false);
    const begin = schema("begin_upload_input");
    const call = { filename: "a.bin", mimeType: "x/y", size: 1, source: "app" };
    expect(begin({ ...call, filename: "a\tb" })).toBe(false);
    expect(begin({ ...call, filename: "a".repeat(256) })).toBe(false);
    expect(begin({ ...call, description: "d".repeat(2001) })).toBe(false);
    expect(begin({ ...call, tags: Array.from({ length: 51 }, (_, i) => `t${i}`) })).toBe(false);
    const tag = schema("tag_input");
    expect(tag({ id: file.id, add: ["t".repeat(65)] })).toBe(false);
    expect(tag({ id: file.id, add: Array.from({ length: 51 }, (_, i) => `t${i}`) })).toBe(false);
    const folder = schema("create_folder_input");
    expect(folder({ manifest: { name: "a\rb" } })).toBe(false);
    expect(folder({ manifest: { name: "a/b" } })).toBe(false);
    expect(JSON.stringify(doc.$defs.create_input)).toContain("At most 32 names");
  });

  test("resolve answers each URI found, with a download URL, or absent", () => {
    const input = schema("resolve_input");
    expect(input({ uris: [uri] })).toBe(true);
    expect(input({ uris: [] })).toBe(false);
    expect(input({ uris: Array(101).fill(uri) })).toBe(false);
    expect(input({ uris: ["https://example.com/x"] })).toBe(false);
    const output = schema("resolve_output");
    const download = { url: "https://store.example/obj?sig=x", expiresAt: at };
    const found = { uri, found: true, file, download };
    expect(output({ files: [found, { uri, found: false }] })).toBe(true);
    const { download: _download, ...noDownload } = found;
    expect(output({ files: [noDownload] })).toBe(false);
    expect(output({ files: [{ ...found, download: { ...download, url: "ftp://x" } }] })).toBe(
      false,
    );
    expect(output({ files: [{ ...found, download: { ...download, method: "GET" } }] })).toBe(false);
    expect(output({ files: [{ uri, found: false, download }] })).toBe(false);
  });

  test("transfer URLs appear only in private outputs", () => {
    const urlProperty = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(urlProperty);
      if (value === null || typeof value !== "object") return false;
      const node = value as Record<string, unknown>;
      const props = node.properties as Record<string, unknown> | undefined;
      if (props && Object.hasOwn(props, "url")) return true;
      return Object.values(node).some(urlProperty);
    };
    const carriers = Object.keys(doc.tools)
      .flatMap((tool) => [`${tool}_input`, `${tool}_output`])
      .filter((key) => urlProperty(doc.$defs[key]))
      .sort();
    expect(carriers).toEqual(["begin_upload_output", "resolve_output"]);
  });

  test("names no blob key and no storage location anywhere", () => {
    const text = JSON.stringify(doc).toLowerCase();
    expect(text).not.toContain("blob");
    for (const word of ['"bucket"', '"objectkey"', '"released"', '"record"']) {
      expect(text).not.toContain(word);
    }
  });

  test("list pages by an opaque cursor, with total and facets optional", () => {
    const input = doc.$defs.list_input?.properties as Record<string, unknown>;
    expect(input.cursor).toBeDefined();
    expect(input.offset).toBeUndefined();
    expect(schema("list_input")({ cursor: "opaque", limit: 50 })).toBe(true);
    expect(schema("list_input")({ cursor: "" })).toBe(false);
    expect(doc.$defs.list_output?.required).toEqual(
      expect.arrayContaining(["files", "folders", "breadcrumb", "nextCursor"]),
    );
    expect(doc.$defs.list_output?.required).not.toContain("total");
    expect(doc.$defs.list_output?.required).not.toContain("facets");
    const zero = { image: 0, document: 0, data: 0, font: 0, other: 0 };
    const page = {
      files: [],
      total: 0,
      folders: [],
      breadcrumb: [],
      facets: { kinds: zero, sources: { chat: 0, agent: 0, app: 0, manual: 0 } },
    };
    expect(schema("list_output")({ ...page, nextCursor: null })).toBe(true);
    expect(schema("list_output")({ ...page, nextCursor: "c" })).toBe(true);
    expect(schema("list_output")(page)).toBe(false);
    const { total: _total, facets: _facets, ...uncounted } = page;
    expect(schema("list_output")({ ...uncounted, nextCursor: null })).toBe(true);
  });

  test("search takes an integer limit from 1 to 200", () => {
    const search = schema("search_input");
    expect(search({ query: "q", limit: 200 })).toBe(true);
    expect(search({ query: "q", limit: 0 })).toBe(false);
    expect(search({ query: "q", limit: 201 })).toBe(false);
    expect(search({ query: "q", limit: 2.5 })).toBe(false);
  });

  test("read takes an optional maxBytes up to 1 MiB", () => {
    const input = schema("read_input");
    expect(input({ id: file.id, maxBytes: 4096 })).toBe(true);
    expect(input({ id: file.id, maxBytes: 1024 * 1024 })).toBe(true);
    expect(input({ id: file.id, maxBytes: 1024 * 1024 + 1 })).toBe(false);
    expect(input({ id: file.id, maxBytes: 0 })).toBe(false);
  });

  test("read takes an optional page list, at most 10, and answers pages beside the record", () => {
    const input = schema("read_input");
    expect(input({ id: file.id })).toBe(true);
    expect(input({ id: file.id, pages: [1, 2] })).toBe(true);
    expect(input({ id: file.id, pages: [] })).toBe(false);
    expect(input({ id: file.id, pages: [0] })).toBe(false);
    expect(input({ id: file.id, pages: Array.from({ length: 11 }, (_, i) => i + 1) })).toBe(false);
    const output = schema("read_output");
    const base = { id: file.id, filename: "r.pdf", mimeType: "application/pdf", size: 1 };
    expect(output({ ...base, extractedText: "hello", truncated: false })).toBe(true);
    const paged = {
      ...base,
      extractedText: null,
      truncated: false,
      totalPages: 3,
      requestedPages: [2, 4],
      missingPages: [4],
      pages: [{ page: 2, text: "two", truncated: false, empty: false }],
    };
    expect(output(paged)).toBe(true);
  });

  test("create keeps today's input shape, and names no type policy", () => {
    const create = schema("create_input");
    const manifest = { filename: "notes.md", mimeType: "text/markdown", folder: "Reports/Q3" };
    expect(create({ manifest, body: "# Notes", encoding: "text" })).toBe(true);
    expect(create({ manifest, body: "aGk=" })).toBe(true);
    expect(create({ manifest, body: "x", encoding: "hex" })).toBe(false);
    expect(create({ manifest: { filename: "a" }, body: "x" })).toBe(false);
    // Which types an implementation accepts is its configuration (CONTRACT.md §5).
    const text = JSON.stringify(doc);
    for (const type of ["text/markdown", "application/pdf", "image/svg+xml", "font/woff2"]) {
      expect(text).not.toContain(type);
    }
  });

  test("a folder id is the implementation's, by grammar", () => {
    const move = schema("move_input");
    expect(move({ ids: [file.id], folderId: "fd_0123456789abcdef01234567" })).toBe(true);
    expect(move({ ids: [file.id], folderId: "folder-1" })).toBe(true);
    expect(move({ ids: [file.id], folderId: "../up" })).toBe(false);
  });

  test("a public output types a record's source as an open string", () => {
    expect(schema("info_output")({ ...file, source: "import" })).toBe(true);
    expect(schema("info_output")({ ...file, source: 1 })).toBe(false);
  });

  test("sizes are non-negative integers", () => {
    expect(schema("info_output")({ ...file, size: 1.5 })).toBe(false);
    expect(schema("info_output")({ ...file, size: -1 })).toBe(false);
    const read = { id: file.id, filename: "a", mimeType: "text/plain", extractedText: null };
    expect(schema("read_output")({ ...read, truncated: false, size: 2.5 })).toBe(false);
  });

  test("its public errors are the closed list the spec names", () => {
    expect(doc.errors.public.map((e) => e.code).sort()).toEqual([
      "conflict",
      "extraction_failed",
      "file_not_found",
      "folder_not_found",
      "invalid_input",
      "not_paged",
      "quota_exceeded",
      "scope_missing",
      "too_large",
      "type_not_allowed",
      "unknown_tool",
    ]);
    expect(doc.errors.private.map((e) => e.code).sort()).toEqual([
      "forbidden",
      "internal_error",
      "invalid_input",
      "quota_exceeded",
      "scope_missing",
      "too_large",
      "type_not_allowed",
      "upload_incomplete",
      "upload_not_found",
    ]);
  });
});

describe("the files contract's type policy", () => {
  const spec = readFileSync(resolve(ROOT, "contracts/files/CONTRACT.md"), "utf-8");

  // Which types an implementation accepts, how it infers one and which kind a type has are
  // its own (CONTRACT.md §5): the spec states the rules and no table of types.
  test("the spec states no type table", () => {
    expect(spec).not.toMatch(/^\s*\| `[a-z]+\/[a-z0-9.+-]+` \|/m);
    expect(spec).not.toMatch(/^\s*\| `(image|font|data|document|other)` \|/m);
    expect(spec).not.toContain("`font/woff2`");
    expect(spec).toContain("Which types it accepts is its configuration");
  });
});

describe("the host context schema", () => {
  const validate = compiler().compile(
    JSON.parse(
      readFileSync(resolve(ROOT, "schemas/host-context/v1/host-context.schema.json"), "utf-8"),
    ),
  );

  test("accepts an optional unattended flag, and carries no grant", () => {
    expect(validate({ principal: "person", unattended: true })).toBe(true);
    expect(validate({ principal: "person", unattended: "yes" })).toBe(false);
    const schema = JSON.parse(
      readFileSync(resolve(ROOT, "schemas/host-context/v1/host-context.schema.json"), "utf-8"),
    ) as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).not.toContain("grant");
  });

  test("accepts an optional contractVersion, major.minor", () => {
    expect(validate({ principal: "host", contractVersion: "1.0" })).toBe(true);
    expect(validate({ principal: "person", contractVersion: "12.34" })).toBe(true);
    for (const v of ["1", "1.0.0", "01.0", "1.01", "v1.0", "", 1]) {
      expect({ v, ok: validate({ principal: "host", contractVersion: v }) }).toEqual({
        v,
        ok: false,
      });
    }
  });

  test("accepts an optional runId, on a run's calls and on the host's own", () => {
    expect(validate({ principal: "person", unattended: true, runId: "run_1" })).toBe(true);
    expect(validate({ principal: "host", workspaceId: "ws_1", ownerId: "u", runId: "run_1" })).toBe(
      true,
    );
    expect(validate({ principal: "person", runId: "" })).toBe(false);
  });
});

describe("the emitter", () => {
  const CLOSED = { additionalProperties: false } as const;
  const tool = (input: TSchema = Type.Object({}, CLOSED), output: TSchema = Type.Object({})) => ({
    input,
    output,
  });
  const source = (
    tools: ContractSource["meta"]["tools"],
    schemas: ContractSource["schemas"],
    shared: ContractSource["shared"] = {},
  ): ContractSource => ({
    meta: {
      $id: "https://schemas.nimblebrain.ai/contracts/example/v1/contract.json",
      title: "Example",
      description: "A contract made to test the emitter.",
      contract: "ai.nimblebrain.example",
      version: "1.0",
      cardinality: "singleton",
      tools,
      errors: { public: [], private: [] },
    },
    schemas,
    shared,
  });

  const CONSENT = { scope: "definition", subject: "/saved/id", statedTools: "/tools" };
  const Tools = Type.Array(Type.String());
  const saveTool = tool(
    Type.Object({ tools: Tools }),
    Type.Object({ saved: Type.Object({ id: Type.String(), tools: Tools }) }),
  );
  const SAVE = {
    visibility: "public",
    unattended: "refused",
    consent: CONSENT,
    annotations: { readOnlyHint: false, destructiveHint: false },
  } as const;

  test("emits a well-formed source", () => {
    const ok = source(
      { save: SAVE, poll: { visibility: "private" } },
      {
        public: { save: saveTool },
        private: {
          poll: tool(Type.Object({ item: Type.Unsafe({ $ref: "#/$defs/item" }) }, CLOSED)),
        },
      },
      { item: Type.Object({ id: Type.String() }) },
    );
    const emitted = JSON.parse(emit(ok));
    expect(emitted.$defs.item).toBeDefined();
    expect(emitted.tools.save.consent).toEqual(CONSENT);
  });

  test("refuses a consent marking on a private tool or on one an unattended run may call", () => {
    const onPrivate = source(
      { poll: { visibility: "private", consent: CONSENT } },
      { public: {}, private: { poll: tool() } },
    );
    expect(() => emit(onPrivate)).toThrow(/carries a consent marking/);
    const onAllowed = source(
      { read: { visibility: "public", unattended: "allowed", consent: CONSENT } },
      { public: { read: tool() }, private: {} },
    );
    expect(() => emit(onAllowed)).toThrow(/carries a consent marking/);
  });

  test("refuses a consent marking whose pointers name nothing its schemas hold", () => {
    const withConsent = (consent: typeof CONSENT) =>
      source({ save: { ...SAVE, consent } }, { public: { save: saveTool }, private: {} });
    expect(() => emit(withConsent({ ...CONSENT, subject: "/saved/missing" }))).toThrow(
      /consent\.subject/,
    );
    expect(() => emit(withConsent({ ...CONSENT, subject: "/saved/tools" }))).toThrow(
      /consent\.subject/,
    );
    expect(() => emit(withConsent({ ...CONSENT, statedTools: "/other" }))).toThrow(
      /consent\.statedTools/,
    );
    expect(() => emit(withConsent({ ...CONSENT, scope: "" }))).toThrow(/names no scope/);
  });

  test("a loads marking sits on a public tool and points at files:// URIs in its input", () => {
    const FileUri = Type.String({ pattern: "^files://[a-z]+$" });
    const input = Type.Object({
      file: FileUri,
      tables: Type.Array(Type.Object({ file: FileUri, name: Type.String() })),
    });
    const READ = {
      visibility: "public",
      unattended: "allowed",
      annotations: { readOnlyHint: true },
    } as const;
    const loading = (loads: string[]) =>
      emit(source({ read: { ...READ, loads } }, { public: { read: tool(input) }, private: {} }));
    const loads = ["/file", "/tables/*/file"];
    expect(JSON.parse(loading(loads)).tools.read.loads).toEqual(loads);
    for (const wrong of ["/missing", "/tables", "/tables/file", "/tables/*/name", "/file/*"]) {
      expect(() => loading([wrong]), wrong).toThrow(/names no files:\/\/ URI/);
    }
    expect(() => loading([])).toThrow(/names nothing/);
    const onPrivate = source(
      { poll: { visibility: "private", loads } },
      { public: {}, private: { poll: tool() } },
    );
    expect(() => emit(onPrivate)).toThrow(/carries a loads marking/);
  });

  test("refuses an unattended marking on a private tool, and a public tool without one", () => {
    for (const unattended of ["refused", "allowed"] as const) {
      const marked = source(
        { poll: { visibility: "private", unattended } },
        { public: {}, private: { poll: tool() } },
      );
      expect(() => emit(marked)).toThrow(/no run reaches a private tool/);
    }
    const unmarked = source(
      { read: { visibility: "public", annotations: { readOnlyHint: true } } },
      { public: { read: tool() }, private: {} },
    );
    expect(() => emit(unmarked)).toThrow(/states no unattended marking/);
  });

  test("refuses a private input that is not closed, at any level it defines", () => {
    const top = source(
      { poll: { visibility: "private" } },
      { public: {}, private: { poll: tool(Type.Object({ id: Type.String() })) } },
    );
    expect(() => emit(top)).toThrow(/poll's input is not closed at \//);
    const inner = source(
      { poll: { visibility: "private" } },
      {
        public: {},
        private: { poll: tool(Type.Object({ at: Type.Object({ x: Type.String() }) }, CLOSED)) },
      },
    );
    expect(() => emit(inner)).toThrow(/poll's input is not closed at \/properties\/at/);
    const untyped = source(
      { poll: { visibility: "private" } },
      {
        public: {},
        private: {
          poll: tool(
            Type.Object(
              { at: Type.Unsafe<{ x?: string }>({ properties: { x: Type.String() } }) },
              CLOSED,
            ),
          ),
        },
      },
    );
    expect(() => emit(untyped)).toThrow(/poll's input is not closed at \/properties\/at/);
  });

  test("refuses annotations on a private tool", () => {
    const bad = source(
      {
        poll: { visibility: "private", annotations: { readOnlyHint: true } },
      },
      { public: {}, private: { poll: tool() } },
    );
    expect(() => emit(bad)).toThrow(/carries annotations/);
  });

  test("refuses a public tool that states no annotations, or no destructiveHint when it writes", () => {
    const none = source(
      { read: { visibility: "public", unattended: "allowed" } },
      { public: { read: tool() }, private: {} },
    );
    expect(() => emit(none)).toThrow(/states no annotations/);
    const noReadOnly = source(
      { read: { visibility: "public", unattended: "allowed", annotations: {} } },
      { public: { read: tool() }, private: {} },
    );
    expect(() => emit(noReadOnly)).toThrow(/states no readOnlyHint/);
    const noDestructive = source(
      {
        save: { visibility: "public", unattended: "allowed", annotations: { readOnlyHint: false } },
      },
      { public: { save: tool() }, private: {} },
    );
    expect(() => emit(noDestructive)).toThrow(/states no destructiveHint/);
  });

  test("refuses a $ref in a public tool's schema", () => {
    const bad = source(
      {
        read: {
          visibility: "public",
          unattended: "allowed",
          annotations: { readOnlyHint: true },
        },
      },
      {
        public: { read: tool(Type.Object({ x: Type.Unsafe({ $ref: "#/$defs/item" }) })) },
        private: {},
      },
      { item: Type.Object({}) },
    );
    expect(() => emit(bad)).toThrow(/holds a \$ref/);
  });

  test("refuses nested $defs in any tool's schema", () => {
    const nested = Type.Unsafe({
      type: "object",
      additionalProperties: false,
      $defs: { x: { type: "string" } },
    });
    const bad = source(
      { poll: { visibility: "private" } },
      { public: {}, private: { poll: tool(nested) } },
    );
    expect(() => emit(bad)).toThrow(/nests \$defs/);
  });
});

describe("the types emitted beside each document", () => {
  const paths = Object.keys(DOCUMENTS).map((name) =>
    resolve(ROOT, `schemas/contracts/${name}/v1/types.d.ts`),
  );

  test("each compiles on its own, strict, with its declarations checked", () => {
    const program = ts.createProgram(paths, {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: [],
    });
    const problems = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(problems).toEqual([]);
  });

  test.each(Object.entries(DOCUMENTS))(
    "%s names a type for every $defs entry and every tool",
    (_n, doc) => {
      const text = emitTypes(doc);
      for (const key of Object.keys(doc.$defs)) {
        expect(text).toContain(`export type ${typeName(key)} = `);
      }
      for (const tool of Object.keys(doc.tools)) {
        expect(text).toContain(
          `input: ${typeName(`${tool}_input`)}; output: ${typeName(`${tool}_output`)}`,
        );
      }
    },
  );

  test("an array of a union holds any mix of its alternatives, and never one bare", () => {
    const dir = mkdtempSync(join(tmpdir(), "contract-types-"));
    const at = (name: string) => resolve(ROOT, `schemas/contracts/${name}/v1/types`);
    const fixture = join(dir, "arrays.ts");
    writeFileSync(
      fixture,
      [
        `import type { ResolveOutput } from ${JSON.stringify(at("files"))};`,
        `import type { GetOutput } from ${JSON.stringify(at("conversations"))};`,
        `type Files = ResolveOutput["files"];`,
        `declare const hit: Extract<Files[number], { found: true }>;`,
        `export const files: Files = [hit, { uri: "files://a", found: false }];`,
        `// @ts-expect-error one entry is not an array of entries`,
        `export const bare: Files = { uri: "files://a", found: false };`,
        `type Blocks = GetOutput["messages"][number]["blocks"];`,
        `declare const tool: Extract<Blocks[number], { type: "tool" }>;`,
        `export const blocks: Blocks = [{ type: "text", text: "a" }, { type: "reasoning", text: "b" }, tool];`,
        `// @ts-expect-error one block is not an array of blocks`,
        `export const one: Blocks = { type: "text", text: "a" };`,
      ].join("\n"),
    );
    try {
      const program = ts.createProgram([fixture], { strict: true, noEmit: true, types: [] });
      const problems = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      expect(problems).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(
      tsType({ type: "array", items: { anyOf: [{ type: "object" }, { type: "string" }] } }, "x"),
    ).toMatch(/^\(\{[\s\S]*\} \| string\)\[\]$/);
  });

  test("an open object takes any other key; a closed one does not", () => {
    expect(tsType({ type: "object", properties: { a: { type: "string" } } }, "x")).toContain(
      "[key: string]: unknown;",
    );
    expect(
      tsType(
        { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
        "x",
      ),
    ).not.toContain("[key: string]");
  });

  test("a shared schema named by $ref is its named type", () => {
    expect(tsType({ $ref: "#/$defs/work_spec" }, "x")).toBe("WorkSpec");
  });

  test("refuses a keyword that shapes a value it does not read", () => {
    expect(() => tsType({ type: "array", prefixItems: [{ type: "string" }] }, "x")).toThrow(
      /does not read "prefixItems"/,
    );
    expect(() => tsType({ allOf: [{ type: "object" }] }, "x")).toThrow(/only conditions are read/);
  });
});
