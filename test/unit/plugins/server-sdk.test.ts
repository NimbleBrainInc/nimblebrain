import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import {
  type ContractDocument,
  contractSchema,
  contractVersionMet,
  HOST_CONTEXT_META_KEY,
  isHost,
  readHostContext,
  refuseUnlessAllowed,
  refuseUnmetVersion,
  toolError,
  toolsOf,
  toolVisibility,
} from "../../../packages/server-sdk/src/index.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const json = (path: string) => JSON.parse(readFileSync(resolve(ROOT, path), "utf-8"));

const CONTRACT = json("schemas/contracts/conversations/v1/contract.json") as ContractDocument;
const TASKS = json("schemas/contracts/tasks/v1/contract.json") as ContractDocument;
const HOST_CONTEXT_SCHEMA = json("schemas/host-context/v1/host-context.schema.json");
const validate = new Ajv2020({ strict: true }).compile(HOST_CONTEXT_SCHEMA);

const meta = (context: unknown) => ({ [HOST_CONTEXT_META_KEY]: context });

/**
 * Values at `params._meta["ai.nimblebrain/context"]`. A reader in any language is held to the
 * schema with fixtures like these: it reads what the schema accepts, and nothing else. The Python
 * reader's suite (`packages/server-sdk-py/tests/test_host_context.py`) holds the same list, each
 * with its verdict, so a fixture added here is added there.
 */
const FIXTURES: unknown[] = [
  { principal: "host" },
  { principal: "person", workspaceId: "ws_1", ownerId: "u", conversationId: "conv_1" },
  { principal: "person", workspaceId: "ws_1", unknownField: { anything: true } },
  {},
  { workspaceId: "ws_1", ownerId: "u" },
  { principal: "admin", workspaceId: "ws_1" },
  { principal: "host", workspaceId: "" },
  { principal: "host", ownerId: 7 },
  { principal: "person", conversationId: null },
  { principal: "person", unattended: true },
  { principal: "person", unattended: false },
  { principal: "person", unattended: "true" },
  { principal: "host", workspaceId: "ws_1", ownerId: "u", runId: "run_1" },
  { principal: "person", runId: "" },
  { principal: "person", runId: 7 },
  { principal: "host", workspaceId: "ws_1", now: "2026-01-01T12:00:00Z" },
  { principal: "person", now: "2026-01-01T12:00:00.123Z" },
  { principal: "person", now: "2026-01-01T12:00:00.123456789Z" },
  { principal: "person", now: "2026-01-01T12:00:00.1234567890Z" },
  { principal: "person", now: "2026-01-01T12:00:00+00:00" },
  { principal: "person", now: "2026-01-01T12:00:00.000-10:00" },
  { principal: "person", now: "2026-01-01 12:00:00Z" },
  { principal: "person", now: "2026-01-01T12:00:00z" },
  { principal: "person", now: "2026-01-01" },
  { principal: "person", now: "" },
  { principal: "person", now: 1767268800000 },
  { principal: "host", contractVersion: "1.0" },
  { principal: "person", contractVersion: "12.34" },
  { principal: "host", contractVersion: "1" },
  { principal: "host", contractVersion: "1.0.0" },
  { principal: "host", contractVersion: "01.0" },
  { principal: "host", contractVersion: "" },
  { principal: "host", contractVersion: 1 },
  null,
  "host",
  ["host"],
];

describe("the host context", () => {
  test("is published with its own $id under host-context/v1", () => {
    expect(HOST_CONTEXT_SCHEMA.$id).toBe(
      "https://schemas.nimblebrain.ai/host-context/v1/host-context.schema.json",
    );
  });

  test("the reader accepts exactly what the published schema accepts", () => {
    for (const value of FIXTURES) {
      const read = readHostContext(meta(value));
      expect({ value, read: read !== undefined }).toEqual({ value, read: validate(value) });
    }
  });

  test("the reader returns the schema's fields and ignores unknown ones", () => {
    expect(readHostContext(meta(FIXTURES[1]))).toEqual({
      principal: "person",
      workspaceId: "ws_1",
      ownerId: "u",
      conversationId: "conv_1",
    });
    expect(readHostContext(meta(FIXTURES[2]))).toEqual({
      principal: "person",
      workspaceId: "ws_1",
    });
    expect(readHostContext(meta({ principal: "person", unattended: true }))).toEqual({
      principal: "person",
      unattended: true,
    });
    expect(
      readHostContext(meta({ principal: "host", workspaceId: "ws_1", runId: "run_1" })),
    ).toEqual({ principal: "host", workspaceId: "ws_1", runId: "run_1" });
    expect(readHostContext(meta({ principal: "host", now: "2026-01-01T12:00:00.5Z" }))).toEqual({
      principal: "host",
      now: "2026-01-01T12:00:00.5Z",
    });
    expect(readHostContext(meta({ principal: "host", contractVersion: "1.2" }))).toEqual({
      principal: "host",
      contractVersion: "1.2",
    });
    expect(readHostContext({})).toBeUndefined();
    expect(readHostContext({ "ai.nimblebrain/scope": { principal: "host" } })).toBeUndefined();
  });

  test("a server meets a contractVersion of its major and a minor no higher than its own", () => {
    expect(contractVersionMet("1.2", {})).toBe(true);
    expect(contractVersionMet("1.2", { contractVersion: "1.0" })).toBe(true);
    expect(contractVersionMet("1.2", { contractVersion: "1.2" })).toBe(true);
    expect(contractVersionMet("1.2", { contractVersion: "1.3" })).toBe(false);
    expect(contractVersionMet("1.2", { contractVersion: "2.0" })).toBe(false);
    expect(contractVersionMet("1.2", { contractVersion: "0.9" })).toBe(false);
  });

  test("refuseUnmetVersion answers -32602 version_unsupported for an unmet version, else null", () => {
    const doc = { contract: "ai.example.things", version: "1.2" };
    expect(refuseUnmetVersion(doc, {})).toBeNull();
    expect(refuseUnmetVersion(doc, { contractVersion: "1.1" })).toBeNull();
    expect(refuseUnmetVersion(doc, { contractVersion: "1.3" })).toEqual({
      code: -32602,
      message: "this server implements ai.example.things 1.2, which does not meet 1.3",
      data: { code: "version_unsupported" },
    });
    expect(refuseUnmetVersion(doc, { contractVersion: "2.0" })?.data.code).toBe(
      "version_unsupported",
    );
  });

  test("a call that names no principal is not host", () => {
    expect(readHostContext(meta({ workspaceId: "ws_1", ownerId: "u" }))).toBeUndefined();
    expect(isHost(readHostContext(meta({ workspaceId: "ws_1", ownerId: "u" })) ?? {})).toBe(false);
    expect(isHost(readHostContext(undefined) ?? {})).toBe(false);
  });
});

describe("the principal rule", () => {
  test("takes visibility from the contract document", () => {
    expect(toolsOf(CONTRACT, "private")).toEqual([
      "create",
      "events",
      "append_events",
      "delete",
      "delete_workspace",
    ]);
    expect(toolVisibility(CONTRACT, "list")).toBe("public");
    expect(toolVisibility(CONTRACT, "toString")).toBeUndefined();
    const listed = contractSchema(CONTRACT, "delete", "input");
    expect(listed).toEqual(CONTRACT.$defs.delete_input!);
    expect(listed).not.toBe(CONTRACT.$defs.delete_input!);
  });

  test("lists a schema that refers to shared $defs with them bundled, so it compiles alone", () => {
    const listed = contractSchema(TASKS, "begin_run", "output");
    expect(Object.keys(listed.$defs as object).sort()).toEqual(["notice", "work_spec"]);
    const validate = new Ajv2020({ strict: false }).compile(listed);
    const run = { decision: "run", runId: "run_1", taskId: "task_1", ownerId: "usr_1" };
    const work = { kind: "agent", prompt: "Summarize.", allowedTools: ["*"] };
    expect(validate({ ...run, work })).toBe(true);
    expect(validate({ ...run, work: { ...work, extra: 1 } })).toBe(false);
    expect(contractSchema(TASKS, "list", "input")).toEqual(TASKS.$defs.list_input!);
    (listed.$defs as Record<string, Record<string, unknown>>).notice!.title = "changed";
    expect((TASKS.$defs.notice as Record<string, unknown>).title).not.toBe("changed");
  });

  test("refuses a private tool to anyone but the host, and nothing else", () => {
    const forbidden = refuseUnlessAllowed(CONTRACT, "events", { principal: "person" });
    expect(JSON.parse(forbidden!.content[0]!.text).code).toBe("forbidden");
    expect(refuseUnlessAllowed(CONTRACT, "events", {})).not.toBeNull();
    expect(refuseUnlessAllowed(CONTRACT, "events", { principal: "host" })).toBeNull();
    expect(refuseUnlessAllowed(CONTRACT, "list", { principal: "person" })).toBeNull();
  });

  test("an error is isError with a JSON {code, error} text", () => {
    expect(toolError("scope_missing", "no workspace")).toEqual({
      content: [{ type: "text", text: '{"code":"scope_missing","error":"no workspace"}' }],
      isError: true,
    });
  });
});
