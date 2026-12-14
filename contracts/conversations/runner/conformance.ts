#!/usr/bin/env bun
/**
 * Black-box conformance runner for `ai.nimblebrain.conversations` 1.0.
 *
 * It speaks only MCP (Streamable HTTP) to the URL it is given and reads only
 * the contract's published document
 * (`schemas/contracts/conversations/v1/contract.json`: tools, visibility,
 * schemas, errors). It imports no implementation code, so it checks an
 * implementation in any language.
 *
 *   bun --no-env-file contracts/conversations/runner/conformance.ts \
 *     --server <url> [--public-only] [transport options] [fixture options]
 *
 * Modes.
 *   --server <url>          the implementation's MCP endpoint. Without --public-only
 *                           every tool is checked, public and private, under several
 *                           scopes and both principals; --carriage must be meta. An
 *                           implementation is conformant when this passes.
 *   --public-only           check only the public tools, as a person, and that no
 *                           private tool is listed or answers a call. This is how a
 *                           host's agent-facing surface (its /mcp/<wsId> door) is
 *                           checked: private tools must be absent there.
 *
 * Transport options. These say how this runner reaches an implementation; they
 * are not part of the contract. Scope and principal are the host context
 * (contracts/host-context/CONTEXT.md), which this runner states as the host does.
 *   --header <k=v>          an extra header on every request (repeatable), such as the
 *                           host's credential for an HTTP server
 *   --bearer-env <VAR>      send `Authorization: Bearer $VAR`; the value is never printed
 *   --carriage <c>          how this runner states each call's scope and principal:
 *                             none     the connection itself fixes both (a URL and a
 *                                      credential, such as a runtime's /mcp/<wsId>,
 *                                      whose principal is a person); the default. Cases
 *                                      that need a second scope skip. --public-only only.
 *                             meta     the host context on each call,
 *                                      params._meta["ai.nimblebrain/context"] =
 *                                      { principal, workspaceId?, ownerId?, conversationId?,
 *                                        now, unattended? }, now the runner's clock
 *                                      unless a case states one
 *   --workspace <id>        the scope's workspace (required unless carriage is none)
 *   --owner <id>            the scope's owner (required unless carriage is none)
 *   --protocol-version <v>  pin this MCP revision instead of negotiating
 *   --tool-prefix <p>       the tools are listed as <p><tool> (a runtime's /mcp/<wsId>
 *                           lists them as conversations__<tool> beside other tools);
 *                           only tools with the prefix are judged
 *
 * Fixture options.
 *   --fixture <convId>      a conversation already in scope whose user messages
 *                           contain --fixture-text; with --public-only and without
 *                           it, the data cases skip (the full run seeds its own)
 *   --fixture-text <text>   default "otters"
 *   --scratch-workspace <id>  a disposable workspace for delete_workspace
 *   --skip <text>           skip every case whose name contains <text> (repeatable)
 *
 * Output: one line per case (`ok`, `FAIL`, `skip`), then a total. Exit 0 when no
 * case fails, 1 when one does, 2 on bad arguments.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Ajv2020 from "ajv/dist/2020.js";

// ── Options and results ──────────────────────────────────────────────────

export type Carriage = "none" | "meta";
export type Principal = "host" | "person";

export interface RunnerOptions {
  server?: string;
  publicOnly?: boolean;
  headers?: Record<string, string>;
  carriage?: Carriage;
  workspace?: string;
  owner?: string;
  protocolVersion?: string;
  toolPrefix?: string;
  fixture?: string;
  fixtureText?: string;
  scratchWorkspace?: string;
  skip?: string[];
  /** Where each case's line goes as it finishes. */
  log?: (line: string) => void;
}

export type CaseStatus = "pass" | "fail" | "skip";

export interface CaseResult {
  name: string;
  status: CaseStatus;
  detail?: string;
}

// ── The contract's files ─────────────────────────────────────────────────

const CONTRACT_PATH = resolve(
  import.meta.dir,
  "../../../schemas/contracts/conversations/v1/contract.json",
);
const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";
const UI_URI = "ui://conversations/browser";
const MCP_APP_MIME = "text/html;profile=mcp-app";
const MODEL = "anthropic:claude-sonnet-5-5";
const ABSENT_ID = "conv_0000000000000000";
/** Every output key that would be a host fact (CONTRACT.md §4, Messages). */
const HOST_FACT_KEYS = ["active", "pending", "ownerId", "workspaceId", "model", "appName"];

interface SchemaRef {
  $ref: string;
}
interface ContractDocument {
  $id: string;
  contract: string;
  version: string;
  tools: Record<
    string,
    {
      visibility: "public" | "private";
      annotations?: Record<string, boolean>;
      input: SchemaRef;
      output: SchemaRef;
    }
  >;
  errors: {
    public: Array<{ code: string }>;
    private: Array<{ code: string }>;
  };
  $defs: Record<string, Record<string, unknown>>;
}
const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as ContractDocument;
const toolsOf = (visibility: "public" | "private") =>
  Object.entries(CONTRACT.tools)
    .filter(([, t]) => t.visibility === visibility)
    .map(([name]) => name);

export const PUBLIC_TOOLS: readonly string[] = toolsOf("public");
export const PRIVATE_TOOLS: readonly string[] = toolsOf("private");

const PRIVATE_CODES = new Set(CONTRACT.errors.private.map((e) => e.code));

/** The conversation id grammar, read from the document. */
export const CONVERSATION_ID = new RegExp(String(CONTRACT.$defs.conversation_id?.pattern));

/**
 * The grammar of a vocabulary type: unprefixed `<noun>.<verb>`. A minor only ever adds such
 * names; a writer's own types carry a reverse-DNS prefix, which the vocabulary never takes.
 */
const VOCABULARY_TYPE = /^[a-z][a-z_]*\.[a-z][a-z_]*$/;

/** The event vocabulary's `$defs` key for a type: `user.message` is `event_user_message`. */
export const eventDefKey = (type: string) => `event_${type.replaceAll(".", "_")}`;

/** Resolve a `$ref` local to the document (`#/<json pointer>`). */
function resolveRef(ref: string): Record<string, unknown> {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}`);
  let node: unknown = CONTRACT;
  for (const raw of ref.slice(2).split("/")) {
    const token = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~");
    node = (node as Record<string, unknown> | undefined)?.[token];
  }
  if (!node || typeof node !== "object") throw new Error(`$ref ${ref} resolves to nothing`);
  return node as Record<string, unknown>;
}

function refOf(tool: string, kind: "input" | "output"): string {
  const entry = CONTRACT.tools[tool];
  if (!entry) throw new Error(`the contract has no tool "${tool}"`);
  return entry[kind].$ref;
}

/** Every `$ref` value in a JSON value. */
function refsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(refsIn);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === "$ref" && typeof v === "string" ? [v] : refsIn(v),
  );
}

/**
 * A tool's input or output schema exactly as it travels in tools/list: the `$defs` entry its
 * `$ref` names, with the shared schemas it refers to (`#/$defs/<name>`) bundled beside it under
 * the same keys, so the same pointers resolve in the listed schema.
 */
export function contractSchema(tool: string, kind: "input" | "output"): Record<string, unknown> {
  const schema = resolveRef(refOf(tool, kind));
  const names = [...new Set(refsIn(schema))].map((r) => r.replace("#/$defs/", ""));
  if (names.length === 0) return schema;
  return { ...schema, $defs: Object.fromEntries(names.map((n) => [n, CONTRACT.$defs[n]])) };
}

// The whole document goes to Ajv, so an output is validated through the tool's own `$ref`.
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(CONTRACT);
/**
 * Throw unless an event matches its vocabulary entry. An event whose type the vocabulary does
 * not name is the writer's own and matches any shape but `$defs/event`.
 */
export function validateEvent(event: unknown): void {
  const key =
    event && typeof event === "object" && typeof (event as { type?: unknown }).type === "string"
      ? eventDefKey((event as { type: string }).type)
      : "event";
  const def = Object.hasOwn(CONTRACT.$defs, key) ? key : "event";
  const validate = ajv.getSchema(`${CONTRACT.$id}#/$defs/${def}`);
  if (!validate) throw new Error(`$defs/${def} does not resolve in the contract`);
  if (!validate(event)) {
    throw new Error(`event fails $defs/${def}: ${ajv.errorsText(validate.errors)}`);
  }
}

function validateOutput(tool: string, value: unknown): void {
  const validate = ajv.getSchema(new URL(refOf(tool, "output"), CONTRACT.$id).href);
  if (!validate) throw new Error(`${tool} output schema does not resolve in the contract`);
  if (!validate(value)) {
    throw new Error(`${tool} output fails its schema: ${ajv.errorsText(validate.errors)}`);
  }
}

// ── Assertions ───────────────────────────────────────────────────────────

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
/** JSON with object keys sorted, so key order never decides equality. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  const a = canonical(actual);
  const e = canonical(expected);
  if (a !== e) throw new Error(`${msg}: got ${a.slice(0, 300)} want ${e.slice(0, 300)}`);
}

// ── Connections ──────────────────────────────────────────────────────────

/** The authenticated context one connection's calls carry. */
interface Context {
  workspace?: string;
  owner?: string;
  conversation?: string;
  principal?: Principal;
  /** The host clock this connection's calls state; the runner's own clock when absent. */
  now?: string;
  /** Leave `now` out, to check that a call without it reads and writes nothing. */
  noNow?: boolean;
  unattended?: boolean;
  /** The context's `contractVersion`: the document's version when absent, none when `false`. */
  contractVersion?: string | false;
}

interface CallResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

/** One MCP connection under one context, as this runner's transport options carry it. */
interface Conn {
  /** Calls a contract tool by its contract name; the tool prefix is added here. */
  call(tool: string, args: Record<string, unknown>): Promise<CallResult>;
  /** The prefixed tools, named without the prefix. */
  listTools(): Promise<ListedTool[]>;
  client: Client;
  close(): Promise<void>;
}

function contextMeta(carriage: Carriage, ctx: Context): Record<string, unknown> | undefined {
  if (carriage !== "meta") return undefined;
  return {
    [HOST_CONTEXT_META_KEY]: {
      ...(ctx.workspace ? { workspaceId: ctx.workspace } : {}),
      ...(ctx.owner ? { ownerId: ctx.owner } : {}),
      ...(ctx.conversation ? { conversationId: ctx.conversation } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(ctx.noNow ? {} : { now: ctx.now ?? new Date().toISOString() }),
      ...(ctx.unattended ? { unattended: true } : {}),
      ...(ctx.contractVersion === false
        ? {}
        : { contractVersion: ctx.contractVersion ?? CONTRACT.version }),
    },
  };
}

async function connect(opts: RunnerOptions, ctx: Context): Promise<Conn> {
  const carriage = opts.carriage ?? "none";
  const prefix = opts.toolPrefix ?? "";
  const headers = opts.headers ?? {};
  // The clock is read per call, as a host reads it as it sends each request.
  const meta = () => contextMeta(carriage, ctx);
  const client = new Client(
    { name: "conversations-contract-conformance", version: "1.0.0" },
    {
      versionNegotiation: { mode: opts.protocolVersion ? { pin: opts.protocolVersion } : "auto" },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(opts.server as string), {
      fetch: (input, init) => {
        const h = new Headers(init?.headers);
        for (const [k, v] of Object.entries(headers)) h.set(k, v);
        return fetch(input, { ...init, headers: h });
      },
    }),
  );
  return {
    client,
    call: async (tool, args) => {
      const m = meta();
      return (await client.callTool({
        name: `${prefix}${tool}`,
        arguments: args,
        ...(m ? { _meta: m } : {}),
      })) as CallResult;
    },
    listTools: async () =>
      ((await client.listTools()).tools as ListedTool[])
        .filter((t) => t.name.startsWith(prefix))
        .map((t) => ({ ...t, name: t.name.slice(prefix.length) })),
    close: () => client.close(),
  };
}

/** A success's payload, checked against the tool's output schema. */
async function okCall(
  conn: Conn,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const r = await conn.call(tool, args);
  if (r.isError) throw new Error(`${tool}: tool error: ${r.content?.[0]?.text}`);
  assert(r.structuredContent, `${tool}: no structuredContent`);
  validateOutput(tool, r.structuredContent);
  return r.structuredContent;
}
/** Throw when an output names a host fact (CONTRACT.md §4, Messages): none of them is the implementation's. */
export function expectNoHostFacts(value: Record<string, unknown>, what: string): void {
  const found = HOST_FACT_KEYS.filter((k) => Object.hasOwn(value, k));
  assert(found.length === 0, `${what} carries host facts: ${found.join(", ")}`);
}

function errorBody(r: CallResult): { code?: string; error?: string } {
  assert(r.isError === true, `expected isError, got ${JSON.stringify(r).slice(0, 200)}`);
  return JSON.parse(r.content?.[0]?.text ?? "{}") as { code?: string; error?: string };
}
/** A private tool's error code, which must be in `errors.private` in the contract. */
function privateCode(r: CallResult): string | undefined {
  const { code } = errorBody(r);
  assert(
    code && PRIVATE_CODES.has(code),
    `code ${String(code)} is not in the contract's errors.private`,
  );
  return code;
}
/**
 * A public error with code `kind`, from `errors.public`. Its `error` is free text, so only its
 * presence is checked: `code` is the API.
 */
function expectPublicError(r: CallResult, kind: string): void {
  const { code, error } = errorBody(r);
  assert(code === kind, `code ${String(code)}, want ${kind}`);
  assert(typeof error === "string", "error is not text");
}

// ── Harness ──────────────────────────────────────────────────────────────

interface Harness {
  results: CaseResult[];
  run(name: string, fn: () => Promise<void>): Promise<void>;
  skip(name: string, why: string): void;
}

function harness(opts: RunnerOptions, results: CaseResult[]): Harness {
  const log = opts.log ?? (() => {});
  const record = (r: CaseResult) => {
    results.push(r);
    const tag = r.status === "pass" ? "ok  " : r.status === "fail" ? "FAIL" : "skip";
    log(`${tag}  ${r.name}${r.detail ? ` (${r.detail})` : ""}`);
  };
  return {
    results,
    async run(name, fn) {
      if ((opts.skip ?? []).some((t) => name.includes(t))) {
        record({ name, status: "skip", detail: "--skip" });
        return;
      }
      try {
        await fn();
        record({ name, status: "pass" });
      } catch (err) {
        record({ name, status: "fail", detail: err instanceof Error ? err.message : String(err) });
      }
    },
    skip(name, why) {
      record({ name, status: "skip", detail: why });
    },
  };
}

/**
 * Every named contract tool is listed with the contract's schemas. A server MAY serve more than
 * the contract (CONTRACT.md §1), so tools outside it are neither required nor checked.
 */
export function checkToolList(tools: ListedTool[], names: readonly string[]): void {
  const listed = new Set(tools.map((t) => t.name));
  const missing = names.filter((n) => !listed.has(n));
  assert(missing.length === 0, `missing contract tools: ${missing.join(", ")}`);
  const contractNames = new Set(names);
  for (const t of tools.filter((x) => contractNames.has(x.name))) {
    eq(t.inputSchema, contractSchema(t.name, "input"), `${t.name} inputSchema`);
    eq(t.outputSchema, contractSchema(t.name, "output"), `${t.name} outputSchema`);
    assert(t.description && t.description.length > 0, `${t.name} has no description`);
  }
}

/** None of the named tools is listed: a host's agent-facing surface hides the private tools. */
export function checkAbsent(tools: ListedTool[], names: readonly string[]): void {
  const hidden = new Set(names);
  const shown = tools.filter((t) => hidden.has(t.name)).map((t) => t.name);
  assert(shown.length === 0, `private tools listed: ${shown.join(", ")}`);
}

/**
 * Every listed public tool carries exactly the annotations its entry in the document states, no
 * more, and no listed private tool carries any.
 */
export function checkAnnotations(tools: ListedTool[]): void {
  for (const t of tools) {
    const entry = CONTRACT.tools[t.name];
    if (!entry) continue;
    if (entry.visibility === "private") {
      const got = t.annotations;
      assert(!got || Object.keys(got).length === 0, `${t.name} is annotated`);
      continue;
    }
    const want = entry.annotations;
    assert(want, `the document states no annotations for ${t.name}`);
    eq(t.annotations ?? {}, want, `${t.name} annotations`);
  }
}

/**
 * A cursor walk never repeats a conversation and never skips one that existed when the first
 * page was read (CONTRACT.md §4). Conversations created later are not constrained.
 */
export function checkCursorWalk(seen: readonly string[], existing: readonly string[]): void {
  eq(seen.length, new Set(seen).size, "a conversation was listed twice");
  for (const id of existing) assert(seen.includes(id), `${id} skipped`);
}

// ── The whole contract: private tools, and public tools as the host reads them ──

const ts = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString();
function turn(text: string, reply: string, at: number, runId: string) {
  return [
    { ts: ts(at), type: "user.message", content: [{ type: "text", text }] },
    { ts: ts(at + 1), type: "run.start", runId, model: MODEL },
    {
      ts: ts(at + 2),
      type: "llm.response",
      runId,
      model: MODEL,
      content: [{ type: "text", text: reply }],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
    { ts: ts(at + 3), type: "run.done", runId, stopReason: "complete" },
  ];
}

interface FullCtx {
  h: Harness;
  opts: RunnerOptions;
  /** The host, in the runner's scope. */
  host: Conn;
  /** A person, in the runner's scope. */
  person: Conn;
  fixtureText: string;
  /** The conversation the full run seeds; the public cases read it. */
  id: string;
}

const createdId = async (conn: Conn): Promise<string> =>
  String(((await okCall(conn, "create", {})).conversation as { id: string }).id);

async function fullBasics(c: FullCtx): Promise<void> {
  const { h, host } = c;
  await h.run("tools/list as host matches the contract schemas", async () =>
    checkToolList(await host.listTools(), [...PUBLIC_TOOLS, ...PRIVATE_TOOLS]),
  );
  await h.run("create in scope", async () => {
    const out = await okCall(host, "create", {});
    const conv = out.conversation as Record<string, unknown>;
    assert(CONVERSATION_ID.test(String(conv.id)), `id ${String(conv.id)}`);
    eq([conv.title, conv.lastModel], [null, null], "fields");
    expectNoHostFacts(conv, "created conversation");
    c.id = String(conv.id);
  });
  await h.run("create with a taken id is conversation_exists", async () => {
    eq(privateCode(await host.call("create", { id: c.id })), "conversation_exists", "code");
  });
  await h.run(
    "append numbers events 1..n per conversation, gapless, batches never split",
    async () => {
      const first = await okCall(host, "append_events", {
        id: c.id,
        events: turn(`hello ${c.fixtureText}`, "hi", 0, "run_a"),
      });
      eq(first.lastSeq, 4, "first batch");
      const second = await okCall(host, "append_events", {
        id: c.id,
        events: turn("second", "again", 10, "run_b"),
      });
      eq(second.lastSeq, 8, "second batch");
      eq((await okCall(host, "append_events", { id: c.id, events: [] })).lastSeq, 8, "empty");
      const all = await okCall(host, "events", { id: c.id });
      const rows = all.events as Array<{ seq: number; event: { type: string } }>;
      eq(
        rows.map((e) => e.seq),
        [1, 2, 3, 4, 5, 6, 7, 8],
        "seqs",
      );
      eq(all.lastSeq, 8, "lastSeq");
      eq(rows[4]?.event.type, "user.message", "order");
    },
  );
  await h.run("events pages by afterSeq, limit and throughSeq", async () => {
    const p = await okCall(host, "events", { id: c.id, afterSeq: 2, limit: 3 });
    eq(
      (p.events as Array<{ seq: number }>).map((e) => e.seq),
      [3, 4, 5],
      "page",
    );
    eq(p.lastSeq, 8, "lastSeq");
    const q = await okCall(host, "events", { id: c.id, afterSeq: 5, throughSeq: 6 });
    eq(
      (q.events as Array<{ seq: number }>).map((e) => e.seq),
      [6],
      "bounded",
    );
  });
  await fullFirstEvents(c);
  await fullExpectedSeq(c);
  await h.run("append to an unknown id is conversation_not_found", async () => {
    const r = await host.call("append_events", { id: ABSENT_ID, events: turn("x", "y", 0, "r") });
    eq(privateCode(r), "conversation_not_found", "code");
  });
  await h.run("invalid input is invalid_input", async () => {
    eq(privateCode(await host.call("append_events", { id: c.id })), "invalid_input", "code");
  });
  await h.run("an unknown tool is unknown_tool", async () => {
    expectPublicError(await host.call("no_such_tool", {}), "unknown_tool");
  });
}

/** Each private tool refuses a person with `forbidden`, and the host sees nothing changed. */
/**
 * The answer a private tool gives a caller that is not `host`: `forbidden`, whatever else is
 * wrong with the call, since the principal is checked before the input and the scope
 * (CONTRACT.md §3). Throws on any other answer, including a success.
 */
export function expectForbidden(r: CallResult, what: string): void {
  if (r.isError !== true) throw new Error(`${what}: a non-host call succeeded`);
  const { code } = JSON.parse(r.content?.[0]?.text ?? "{}") as { code?: string };
  if (code !== "forbidden") throw new Error(`${what}: code ${String(code)}, want forbidden`);
}

async function withConn<T>(
  opts: RunnerOptions,
  ctx: Context,
  fn: (conn: Conn) => Promise<T>,
): Promise<T> {
  const conn = await connect(opts, ctx);
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

async function fullForbidden(c: FullCtx): Promise<void> {
  const { h, host, person, opts } = c;
  const scope = { workspace: opts.workspace, owner: opts.owner };
  await h.run(
    "every private tool answers a person with forbidden and changes nothing",
    async () => {
      const count = async () =>
        ((await okCall(host, "list", { limit: 200 })).conversations as unknown[]).length;
      const before = await count();
      expectForbidden(await person.call("create", {}), "create");
      expectForbidden(await person.call("events", { id: c.id }), "events");
      const append = { id: c.id, events: turn("intruder", "no", 100, "run_x") };
      expectForbidden(await person.call("append_events", append), "append_events");
      expectForbidden(await person.call("delete", { id: c.id }), "delete");
      eq(await count(), before, "conversation count");
      eq((await okCall(host, "events", { id: c.id, afterSeq: 8 })).lastSeq, 8, "lastSeq");
      await okCall(host, "get", { id: c.id, expand: "metadata" });
    },
  );
  await h.run("a call that names no principal is not host", () =>
    withConn(opts, scope, async (anon) => {
      expectForbidden(await anon.call("create", {}), "create");
      expectForbidden(await anon.call("events", { id: c.id }), "events");
    }),
  );
  await h.run("a private tool is never reachable from a run: an unattended call is forbidden", () =>
    withConn(opts, { ...scope, principal: "person", unattended: true }, async (run) => {
      expectForbidden(await run.call("create", {}), "create");
      expectForbidden(await run.call("events", { id: c.id }), "events");
      const append = { id: c.id, events: turn("intruder", "no", 100, "run_x") };
      expectForbidden(await run.call("append_events", append), "append_events");
      expectForbidden(await run.call("delete", { id: c.id }), "delete");
      eq((await okCall(host, "events", { id: c.id, afterSeq: 8 })).lastSeq, 8, "lastSeq");
    }),
  );
  await h.run("forbidden comes before the input and the scope", async () => {
    expectForbidden(await person.call("create", { id: 42 }), "create with invalid input");
    expectForbidden(await person.call("events", { id: 42 }), "events with invalid input");
    await withConn(opts, { owner: opts.owner, principal: "person" }, async (unscoped) => {
      expectForbidden(await unscoped.call("create", {}), "create with no workspace");
    });
  });
  const name = "delete_workspace answers a person with forbidden and deletes nothing";
  if (!opts.scratchWorkspace) {
    h.skip(name, "no --scratch-workspace to try it in");
    return;
  }
  await h.run(name, async () => {
    const scratch = { workspace: opts.scratchWorkspace, owner: opts.owner };
    await withConn(opts, { ...scratch, principal: "host" }, async (scratchHost) => {
      const made = (await okCall(scratchHost, "create", {})).conversation as {
        id: string;
      };
      try {
        await withConn(opts, { ...scratch, principal: "person" }, async (scratchPerson) => {
          expectForbidden(await scratchPerson.call("delete_workspace", {}), "delete_workspace");
        });
        await okCall(scratchHost, "get", { id: made.id, expand: "metadata" });
      } finally {
        await scratchHost.call("delete", { id: made.id });
      }
    });
  });
}

/** The seqs and types of every event of a conversation, in order. */
async function storedTypes(conn: Conn, id: string): Promise<Array<[number, string]>> {
  const rows = (await okCall(conn, "events", { id })).events as Array<{
    seq: number;
    event: { type: string };
  }>;
  return rows.map((r) => [r.seq, r.event.type]);
}

/** `create({ events })` writes a conversation and its first events in one step, all or none. */
async function fullFirstEvents(c: FullCtx): Promise<void> {
  const { h, host } = c;
  await h.run("create with events writes them as seq 1..n and projects them", async () => {
    const events = [
      ...turn("first", "reply", 200, "run_first"),
      { ts: ts(210), type: "metadata.title", title: "Opened" },
    ];
    const out = await okCall(host, "create", { events });
    const conv = out.conversation as Record<string, unknown>;
    const id = String(conv.id);
    try {
      eq(out.lastSeq, events.length, "lastSeq");
      eq([conv.title, conv.lastModel, conv.updatedAt], ["Opened", MODEL, ts(210)], "projection");
      eq(
        await storedTypes(host, id),
        events.map((e, i) => [i + 1, e.type]),
        "stored",
      );
      const empty = await okCall(host, "create", { events: [] });
      const emptyId = String((empty.conversation as { id: string }).id);
      eq(empty.lastSeq, 0, "lastSeq of an empty create");
      await okCall(host, "delete", { id: emptyId });
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run("create with an event that is not one writes nothing", async () => {
    const id = freshId();
    const events = [...turn("x", "y", 220, "run_bad"), { type: "user.message" }];
    eq(privateCode(await host.call("create", { id, events })), "invalid_input", "code");
    eq((await okCall(host, "events", { id })).events, [], "events");
    expectPublicError(await host.call("get", { id, expand: "metadata" }), "conversation_not_found");
    // Nothing was made, so the id is free.
    await okCall(host, "create", { id });
    await okCall(host, "delete", { id });
  });
  await h.run("create with a taken id and events writes nothing to the one stored", async () => {
    const before = (await okCall(host, "events", { id: c.id, limit: 1 })).lastSeq;
    const r = await host.call("create", { id: c.id, events: turn("x", "y", 230, "run_taken") });
    eq(privateCode(r), "conversation_exists", "code");
    eq((await okCall(host, "events", { id: c.id, limit: 1 })).lastSeq, before, "lastSeq");
  });
}

/**
 * `append_events` with `expectedSeq` appends only on that last seq, judged with the write;
 * otherwise `seq_conflict`, writing nothing. A re-sent batch whose answer was lost is told
 * from one that never landed by the events after `expectedSeq`.
 */
async function fullExpectedSeq(c: FullCtx): Promise<void> {
  const { h, host } = c;
  await h.run("append with the last seq as expectedSeq appends", async () => {
    const id = await createdId(host);
    try {
      const first = turn("a", "b", 300, "run_e1");
      eq(
        (await okCall(host, "append_events", { id, events: first, expectedSeq: 0 })).lastSeq,
        4,
        "",
      );
      const second = turn("c", "d", 310, "run_e2");
      eq(
        (await okCall(host, "append_events", { id, events: second, expectedSeq: 4 })).lastSeq,
        8,
        "",
      );
      eq((await okCall(host, "append_events", { id, events: [], expectedSeq: 8 })).lastSeq, 8, "");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run("append with another expectedSeq is seq_conflict and writes nothing", async () => {
    const id = await createdId(host);
    try {
      await okCall(host, "append_events", { id, events: turn("a", "b", 320, "run_c1") });
      for (const expectedSeq of [0, 3, 5, 99]) {
        const events = turn("no", "no", 330, `run_c${expectedSeq}`);
        eq(
          privateCode(await host.call("append_events", { id, events, expectedSeq })),
          "seq_conflict",
          `expectedSeq ${expectedSeq}`,
        );
      }
      eq(
        privateCode(await host.call("append_events", { id, events: [], expectedSeq: 0 })),
        "seq_conflict",
        "an empty batch",
      );
      eq((await okCall(host, "events", { id, limit: 1 })).lastSeq, 4, "lastSeq");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run("a batch re-sent after a lost answer lands once, and events tells so", async () => {
    const id = await createdId(host);
    try {
      const batch = turn("once", "only", 340, "run_once");
      await okCall(host, "append_events", { id, events: batch, expectedSeq: 0 });
      // The host never saw that answer, so it sends the batch again on the same seq.
      const again = await host.call("append_events", { id, events: batch, expectedSeq: 0 });
      eq(privateCode(again), "seq_conflict", "the re-sent batch");
      const after = (await okCall(host, "events", { id, afterSeq: 0, throughSeq: batch.length }))
        .events as Array<{ seq: number; event: Record<string, unknown> }>;
      eq(
        after.map((r) => [r.seq, r.event]),
        batch.map((e, i) => [i + 1, e]),
        "the events after expectedSeq are the batch",
      );
      eq((await okCall(host, "events", { id, limit: 1 })).lastSeq, batch.length, "lastSeq");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run("expectedSeq on a conversation out of scope is conversation_not_found", async () => {
    const r = await host.call("append_events", { id: ABSENT_ID, events: [], expectedSeq: 0 });
    eq(privateCode(r), "conversation_not_found", "code");
  });
}

/**
 * A JSON-RPC error refused the request before any tool ran: `code`, and `data.code` when
 * given. Throws when the request succeeded or failed any other way.
 */
async function expectRpcError(fn: () => Promise<unknown>, code: number, dataCode?: string) {
  let thrown: unknown;
  try {
    await fn();
  } catch (err) {
    thrown = err;
  }
  assert(thrown !== undefined, "the request succeeded");
  const e = thrown as { code?: unknown; data?: unknown };
  assert(e.code === code, `JSON-RPC code ${String(e.code)}, want ${code}`);
  if (dataCode !== undefined) {
    const data = e.data && typeof e.data === "object" ? (e.data as { code?: unknown }).code : 0;
    assert(data === dataCode, `data.code ${String(data)}, want ${dataCode}`);
  }
}

/** The document's version with its minor raised by one: a version no server of it meets. */
function nextMinor(version: string): string {
  const [major, minor] = version.split(".").map(Number);
  return `${major}.${(minor ?? 0) + 1}`;
}

/** The conventions every contract's private tools share (host-context §8, §9). */
async function fullConventions(c: FullCtx): Promise<void> {
  const { h, host, opts } = c;
  const scope = { workspace: opts.workspace, owner: opts.owner, principal: "host" as const };
  await h.run("every private input is closed: an unknown field is invalid_input", async () => {
    const lastSeq = async () => (await okCall(host, "events", { id: c.id, limit: 1 })).lastSeq;
    const before = await lastSeq();
    const events = turn("closed", "no", 300, "run_closed");
    const cases: Array<[string, Record<string, unknown>]> = [
      ["create", { surprise: true }],
      ["events", { id: c.id, surprise: true }],
      ["append_events", { id: c.id, events, surprise: true }],
      ["append_events", { id: c.id, events, version: CONTRACT.version }],
      ["delete", { id: c.id, surprise: true }],
    ];
    for (const [tool, args] of cases) {
      eq(privateCode(await host.call(tool, args)), "invalid_input", `${tool} with an extra field`);
    }
    eq(await lastSeq(), before, "lastSeq");
  });
  await h.run(
    "contractVersion: a call the server does not meet is refused version_unsupported",
    () =>
      withConn(opts, scope, async (stated) => {
        await okCall(stated, "events", { id: c.id, limit: 1 });
        for (const contractVersion of [nextMinor(CONTRACT.version), "99.0"]) {
          await withConn(opts, { ...scope, contractVersion }, async (unmet) => {
            await expectRpcError(
              () => unmet.call("events", { id: c.id, limit: 1 }),
              -32602,
              "version_unsupported",
            );
            await expectRpcError(
              () => unmet.call("list", { limit: 1 }),
              -32602,
              "version_unsupported",
            );
          });
        }
        await withConn(opts, { ...scope, contractVersion: false }, async (unstated) => {
          await okCall(unstated, "events", { id: c.id, limit: 1 });
        });
      }),
  );
}

async function fullWalls(c: FullCtx, other: Conn, elsewhere: Conn): Promise<void> {
  const { h } = c;
  await h.run("another owner and another workspace see nothing", async () => {
    for (const [conn, who] of [
      [other, "other owner"],
      [elsewhere, "other workspace"],
    ] as const) {
      expectPublicError(await conn.call("get", { id: c.id }), "conversation_not_found");
      eq((await okCall(conn, "events", { id: c.id })).events, [], `${who} events`);
    }
    eq(
      privateCode(await other.call("append_events", { id: c.id, events: [] })),
      "conversation_not_found",
      "other owner append",
    );
    const l = await okCall(other, "list", { limit: 200 });
    assert(
      !(l.conversations as Array<{ id: string }>).some((s) => s.id === c.id),
      "listed to another owner",
    );
    const s = await okCall(other, "search", { query: c.fixtureText });
    assert(
      !(s.results as Array<{ id: string }>).some((x) => x.id === c.id),
      "found by another owner",
    );
    eq((await okCall(other, "delete", { id: c.id })).deleted, false, "other owner delete");
  });
  await h.run(
    "create in a never-seen workspace succeeds: the host's workspace exists",
    async () => {
      try {
        const first = await createdId(elsewhere);
        await okCall(elsewhere, "get", { id: first, expand: "metadata" });
        await okCall(elsewhere, "delete_workspace", {});
        // After a purge the workspace is still the host's: create makes its storage again.
        const again = await createdId(elsewhere);
        await okCall(elsewhere, "get", { id: again, expand: "metadata" });
      } finally {
        await elsewhere.call("delete_workspace", {});
      }
    },
  );
}

async function fullLifecycle(c: FullCtx): Promise<void> {
  const { h, host } = c;
  await h.run("update records a title as an event; get projects it", async () => {
    eq((await okCall(host, "update", { id: c.id, title: "Conformance" })).title, "Conformance", "");
    const e = await okCall(host, "events", { id: c.id, afterSeq: 8 });
    eq((e.events as Array<{ event: { type: string } }>)[0]?.event.type, "metadata.title", "event");
    const got = await okCall(host, "get", { id: c.id, expand: "metadata" });
    eq((got.metadata as { title: unknown }).title, "Conformance", "get title");
  });
  await h.run("list and search find it", async () => {
    const l = await okCall(host, "list", { limit: 200 });
    const row = (l.conversations as Array<Record<string, unknown>>).find((s) => s.id === c.id);
    assert(row, "not listed");
    eq([row.title, row.messageCount], ["Conformance", 4], "row");
    const s = await okCall(host, "search", { query: c.fixtureText });
    assert(
      (s.results as Array<{ id: string }>).some((x) => x.id === c.id),
      "not found by search",
    );
  });
  await h.run("a list cursor is stable under inserts: no repeats, no skips", async () => {
    const made: string[] = [];
    for (let i = 0; i < 3; i++) made.push(await createdId(host));
    const first = await okCall(host, "list", { limit: 2, sortBy: "created" });
    assert(typeof first.nextCursor === "string", "no nextCursor on a partial page");
    const inserted = await createdId(host);
    const seen = (first.conversations as Array<{ id: string }>).map((x) => x.id);
    let next: unknown = first.nextCursor;
    while (typeof next === "string") {
      const page = await okCall(host, "list", { limit: 2, sortBy: "created", cursor: next });
      seen.push(...(page.conversations as Array<{ id: string }>).map((x) => x.id));
      next = page.nextCursor;
    }
    // A conversation created after the first page MAY appear or be absent (CONTRACT.md §4).
    checkCursorWalk(seen, [...made, c.id]);
    for (const id of [...made, inserted]) await okCall(host, "delete", { id });
  });
  await h.run("delete removes it; a second delete answers false", async () => {
    const temp = await createdId(host);
    eq((await okCall(host, "delete", { id: temp })).deleted, true, "delete");
    expectPublicError(await host.call("get", { id: temp }), "conversation_not_found");
    eq((await okCall(host, "delete", { id: temp })).deleted, false, "again");
  });
}

async function fullDeleteWorkspace(c: FullCtx): Promise<void> {
  const { opts } = c;
  const scratch = opts.scratchWorkspace;
  if (!scratch) {
    c.h.skip("delete_workspace removes every owner's conversations", "no --scratch-workspace");
    return;
  }
  await c.h.run("delete_workspace removes every owner's conversations", async () => {
    const owner = opts.owner as string;
    const a = await connect(opts, { workspace: scratch, owner, principal: "host" });
    const b = await connect(opts, { workspace: scratch, owner: `${owner}_b`, principal: "host" });
    try {
      const ids = [await createdId(a), await createdId(b)];
      const out = await okCall(a, "delete_workspace", {});
      eq(out.removed, { conversations: ids.length }, "removed");
      eq((await okCall(b, "events", { id: ids[1] })).events, [], "gone");
      eq((await okCall(a, "list", { limit: 200 })).conversations, [], "listed");
      eq((await okCall(b, "list", { limit: 200 })).conversations, [], "listed to the other owner");
      expectPublicError(
        await b.call("get", { id: ids[1], expand: "metadata" }),
        "conversation_not_found",
      );
      eq((await okCall(a, "delete_workspace", {})).removed, { conversations: 0 }, "idempotent");
    } finally {
      await a.close();
      await b.close();
    }
  });
  await c.h.run("delete_workspace's input is closed: an unknown field purges nothing", async () => {
    const owner = opts.owner as string;
    const a = await connect(opts, { workspace: scratch, owner, principal: "host" });
    try {
      const id = await createdId(a);
      const r = await a.call("delete_workspace", { ownerId: owner });
      eq(privateCode(r), "invalid_input", "code");
      await okCall(a, "get", { id, expand: "metadata" });
      eq((await okCall(a, "delete_workspace", {})).removed, { conversations: 1 }, "removed");
    } finally {
      await a.close();
    }
  });
  await c.h.run("delete_workspace needs a workspace and no owner", async () => {
    const owner = opts.owner as string;
    const a = await connect(opts, { workspace: scratch, owner, principal: "host" });
    const workspaceOnly = await connect(opts, { workspace: scratch, principal: "host" });
    try {
      const id = await createdId(a);
      const out = await okCall(workspaceOnly, "delete_workspace", {});
      eq(out.removed, { conversations: 1 }, "removed");
      expectPublicError(await a.call("get", { id, expand: "metadata" }), "conversation_not_found");
      eq((await okCall(a, "list", { limit: 200 })).conversations, [], "listed");
    } finally {
      await a.close();
      await workspaceOnly.close();
    }
  });
}

/** A fresh id in the document's grammar, for cases that name one. */
function freshId(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `conv_${hex}`;
}

type Message = Record<string, unknown> & { role?: string; blocks?: unknown[] };

async function messagesOf(conn: Conn, id: string): Promise<Message[]> {
  return (await okCall(conn, "get", { id, expand: "full" })).messages as Message[];
}

/** The vocabulary, what the implementation writes, and events read back as written. */
async function fullVocabulary(c: FullCtx): Promise<void> {
  const { h, host, opts } = c;
  await h.run("every vocabulary entry the document names is an open object", async () => {
    const keys = Object.keys(CONTRACT.$defs).filter((k) => k.startsWith("event_"));
    assert(keys.length > 0, "no event_<type> entries");
    for (const k of keys) {
      const def = CONTRACT.$defs[k] as { additionalProperties?: unknown };
      assert(def.additionalProperties !== false, `${k} is closed`);
    }
  });
  await h.run("every vocabulary type is unprefixed <noun>.<verb>, named by its entry", async () => {
    for (const k of Object.keys(CONTRACT.$defs).filter((k) => k.startsWith("event_"))) {
      const def = CONTRACT.$defs[k] as { properties?: { type?: { const?: unknown } } };
      const type = def.properties?.type?.const;
      assert(typeof type === "string", `${k} names no type`);
      assert(VOCABULARY_TYPE.test(type), `${k}: "${type}" is not unprefixed <noun>.<verb>`);
      eq(eventDefKey(type), k, `${type}'s entry`);
    }
  });
  await h.run("events come back as written, each matching its vocabulary entry", async () => {
    const id = await createdId(host);
    const written = [
      ...turn("vocabulary", "checked", 0, "run_v"),
      { ts: ts(5), type: "ai.nimblebrain.conformance.own_type", payload: { kept: true } },
    ];
    for (const e of written) validateEvent(e);
    await okCall(host, "append_events", { id, events: written });
    const read = (await okCall(host, "events", { id })).events as Array<{ event: unknown }>;
    eq(
      read.map((r) => r.event),
      written,
      "events",
    );
    await okCall(host, "delete", { id });
  });
  await h.run("update writes a metadata.title that matches its entry, at the context's now", () =>
    withConn(
      opts,
      { workspace: opts.workspace, owner: opts.owner, principal: "person", now: ts(500) },
      async (at) => {
        const id = await createdId(host);
        try {
          await okCall(host, "append_events", { id, events: turn("t", "r", 0, "run_t") });
          const out = await okCall(at, "update", { id, title: "At now" });
          eq(out.updatedAt, ts(500), "updatedAt");
          const page = await okCall(host, "events", { id, afterSeq: 4 });
          const event = (page.events as Array<{ event: Record<string, unknown> }>)[0]?.event;
          assert(event, "no event written");
          validateEvent(event);
          eq([event.type, event.ts, event.title], ["metadata.title", ts(500), "At now"], "event");
        } finally {
          await host.call("delete", { id });
        }
      },
    ),
  );
}

/** The clock rule: instants are the context's `now`, and a call without one does nothing. */
async function fullClock(c: FullCtx): Promise<void> {
  const { h, opts } = c;
  const scope = { workspace: opts.workspace, owner: opts.owner };
  const NOW = "2031-02-03T04:05:06.000Z";
  await h.run("create records createdAt at the context's now", () =>
    withConn(opts, { ...scope, principal: "host", now: NOW }, async (at) => {
      const conv = (await okCall(at, "create", {})).conversation as Record<string, unknown>;
      eq([conv.createdAt, conv.updatedAt], [NOW, NOW], "instants");
      await at.call("delete", { id: conv.id });
    }),
  );
  await h.run("stats computes its period on the context's now", () =>
    withConn(opts, { ...scope, principal: "person", now: NOW }, async (at) => {
      const week = (await okCall(at, "stats", { period: "week" })).period;
      eq(week, { since: "2031-01-27T04:05:06.000Z", until: NOW }, "week");
      const day = (await okCall(at, "stats", { period: "day" })).period;
      eq(day, { since: "2031-02-02T04:05:06.000Z", until: NOW }, "day");
    }),
  );
  await h.run("a call without now reads and writes nothing (scope_missing)", () =>
    withConn(opts, { ...scope, principal: "host", noNow: true }, async (bare) => {
      eq(privateCode(await bare.call("create", {})), "scope_missing", "create");
      eq(privateCode(await bare.call("events", { id: c.id })), "scope_missing", "events");
      expectPublicError(await bare.call("list", {}), "scope_missing");
      expectPublicError(await bare.call("get", { id: c.id }), "scope_missing");
    }),
  );
  await h.run("a conversation years old is still listed and read whole", async () => {
    const later = new Date(Date.now() + 10 * 365 * 86_400_000).toISOString();
    const want = await okCall(c.host, "events", { id: c.id });
    await withConn(opts, { ...scope, principal: "host", now: later }, async (at) => {
      const listed = (await okCall(at, "list", { limit: 200 })).conversations;
      assert(
        (listed as Array<{ id?: string }>).some((row) => row.id === c.id),
        "not listed",
      );
      await okCall(at, "get", { id: c.id, expand: "full" });
      eq(await okCall(at, "events", { id: c.id }), want, "events");
    });
  });
}

/** `update` is refused unattended; ids are unique per workspace. */
async function fullMarkings(c: FullCtx, other: Conn): Promise<void> {
  const { h, host, opts } = c;
  await h.run("update is refused unattended and changes nothing; reads are allowed", () =>
    withConn(
      opts,
      { workspace: opts.workspace, owner: opts.owner, principal: "person", unattended: true },
      async (run) => {
        const before = (
          (await okCall(host, "get", { id: c.id, expand: "metadata" })).metadata as {
            title: unknown;
          }
        ).title;
        expectPublicError(
          await run.call("update", { id: c.id, title: "From a run" }),
          "unattended_refused",
        );
        const after = (await okCall(run, "get", { id: c.id, expand: "metadata" })).metadata as {
          title: unknown;
        };
        eq(after.title, before, "title");
        await okCall(run, "list", { limit: 1 });
        await okCall(run, "search", { query: c.fixtureText });
        await okCall(run, "stats", {});
        await okCall(run, "export", { id: c.id, format: "json" });
      },
    ),
  );
  await h.run("an id is unique within its workspace, across owners", async () => {
    const id = freshId();
    await okCall(host, "create", { id });
    try {
      eq(privateCode(await other.call("create", { id })), "conversation_exists", "other owner");
      expectPublicError(await other.call("get", { id }), "conversation_not_found");
      eq((await okCall(other, "delete", { id })).deleted, false, "other owner delete");
      await okCall(host, "get", { id, expand: "metadata" });
    } finally {
      await host.call("delete", { id });
    }
  });
}

/** Projections: unknown types ignored, open and interrupted runs, no host facts, bounds. */
async function fullProjections(c: FullCtx): Promise<void> {
  const { h, host } = c;
  await h.run("an event type outside the vocabulary is ignored by every projection", async () => {
    const id = await createdId(host);
    try {
      await okCall(host, "append_events", { id, events: turn("plain", "reply", 0, "run_u") });
      const row = async () =>
        (
          (await okCall(host, "list", { limit: 200 })).conversations as Array<
            Record<string, unknown>
          >
        ).find((r) => r.id === id);
      const before = { messages: await messagesOf(host, id), row: await row() };
      const unknown = {
        ts: ts(9),
        type: "ai.nimblebrain.conformance.unknown",
        content: [{ type: "text", text: "never shown" }],
        runId: "run_u",
        usage: { inputTokens: 999, outputTokens: 999 },
        title: "never a title",
      };
      eq((await okCall(host, "append_events", { id, events: [unknown] })).lastSeq, 5, "seq");
      eq(await messagesOf(host, id), before.messages, "messages");
      const after = await row();
      assert(after && before.row, "not listed");
      for (const k of [
        "title",
        "messageCount",
        "totalInputTokens",
        "totalOutputTokens",
        "preview",
      ]) {
        eq(after[k], before.row[k], k);
      }
      const md = String((await okCall(host, "export", { id, format: "markdown" })).content);
      assert(!md.includes("never shown"), "unknown event rendered");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run("a trailing run with no terminal event is open, not interrupted", async () => {
    const id = await createdId(host);
    try {
      const start = ts(21);
      await okCall(host, "append_events", {
        id,
        events: [
          { ts: ts(20), type: "user.message", content: [{ type: "text", text: "still going" }] },
          { ts: start, type: "run.start", runId: "run_open", model: MODEL },
          {
            ts: ts(22),
            type: "llm.response",
            runId: "run_open",
            model: MODEL,
            content: [{ type: "text", text: "partial" }],
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ],
      });
      const open = (await messagesOf(host, id)).at(-1);
      assert(open?.role === "assistant", "no assistant message for the open run");
      assert(!Object.hasOwn(open, "stopReason"), `stopReason ${String(open.stopReason)}`);
      assert(!Object.hasOwn(open, "pending"), "pending is the host's");
      eq(open.timestamp, start, "an open run's timestamp is its run.start's");
      await okCall(host, "append_events", {
        id,
        events: [{ ts: ts(30), type: "user.message", content: [{ type: "text", text: "next" }] }],
      });
      const cut = (await messagesOf(host, id)).at(-2);
      eq(cut?.stopReason, "interrupted", "a run a later turn cut off");
      eq(cut?.timestamp, ts(30), "an interrupted run's timestamp");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run(
    "every ended run's message says how it ended; only the open run's does not",
    async () => {
      const id = await createdId(host);
      try {
        const run = (at: number, runId: string, end: Record<string, unknown> | null) => [
          { ts: ts(at), type: "user.message", content: [{ type: "text", text: runId }] },
          { ts: ts(at + 1), type: "run.start", runId, model: MODEL },
          {
            ts: ts(at + 2),
            type: "llm.response",
            runId,
            model: MODEL,
            content: [{ type: "text", text: `reply ${runId}` }],
            usage: { inputTokens: 1, outputTokens: 1 },
          },
          ...(end ? [{ ts: ts(at + 3), runId, ...end }] : []),
        ];
        await okCall(host, "append_events", {
          id,
          events: [
            ...run(0, "run_complete", { type: "run.done", stopReason: "complete" }),
            ...run(10, "run_bare", { type: "run.done" }),
            ...run(20, "run_limit", { type: "run.done", stopReason: "max_iterations" }),
            ...run(30, "run_error", { type: "run.error" }),
            ...run(40, "run_cut", null),
            ...run(50, "run_open", null),
          ],
        });
        const got = (await messagesOf(host, id))
          .filter((m) => m.role === "assistant")
          .map((m) => (Object.hasOwn(m, "stopReason") ? m.stopReason : "(absent)"));
        eq(
          got,
          ["complete", "complete", "max_iterations", "error", "interrupted", "(absent)"],
          "stopReasons",
        );
      } finally {
        await host.call("delete", { id });
      }
    },
  );
  await h.run("no output carries a host fact", async () => {
    const id = await createdId(host);
    try {
      await okCall(host, "append_events", {
        id,
        events: [
          { ts: ts(0), type: "user.message", content: [{ type: "text", text: "use a tool" }] },
          { ts: ts(1), type: "run.start", runId: "run_f", model: MODEL },
          {
            ts: ts(2),
            type: "llm.response",
            runId: "run_f",
            model: MODEL,
            content: [{ type: "tool-call", toolCallId: "tc1", toolName: "app__do", input: {} }],
            usage: { inputTokens: 1, outputTokens: 1 },
          },
          {
            ts: ts(3),
            type: "tool.done",
            runId: "run_f",
            id: "tc1",
            ok: true,
            ms: 1,
            output: "ok",
          },
        ],
      });
      const rows = (await okCall(host, "list", { limit: 200 })).conversations as Array<
        Record<string, unknown>
      >;
      for (const r of rows) expectNoHostFacts(r, "list row");
      const got = await okCall(host, "get", { id, expand: "full" });
      expectNoHostFacts(got.metadata as Record<string, unknown>, "get metadata");
      for (const m of got.messages as Message[]) {
        expectNoHostFacts(m, "message");
        for (const tc of (m.toolCalls as Array<Record<string, unknown>> | undefined) ?? []) {
          expectNoHostFacts(tc, "tool call");
        }
      }
      expectNoHostFacts(await okCall(host, "update", { id, title: "Facts" }), "update");
    } finally {
      await host.call("delete", { id });
    }
  });
  await h.run(
    "events pages are never empty while events remain, and bound their size",
    async () => {
      const id = await createdId(host);
      try {
        const big = "x".repeat(256 * 1024);
        const events = Array.from({ length: 6 }, (_, i) => ({
          ts: ts(i),
          type: "ai.nimblebrain.conformance.bulk",
          payload: big,
        }));
        await okCall(host, "append_events", { id, events });
        const seen: number[] = [];
        let afterSeq = 0;
        for (let i = 0; i < 20 && afterSeq < 6; i++) {
          const page = await okCall(host, "events", { id, afterSeq, limit: 5000 });
          const seqs = (page.events as Array<{ seq: number }>).map((e) => e.seq);
          assert(seqs.length > 0, `an empty page after seq ${afterSeq} of 6`);
          seen.push(...seqs);
          afterSeq = seqs.at(-1) as number;
        }
        eq(seen, [1, 2, 3, 4, 5, 6], "seqs");
        eq((await okCall(host, "events", { id, afterSeq: 6 })).events, [], "past the end");
      } finally {
        await host.call("delete", { id });
      }
    },
  );
  await h.run(
    "get says when a size bound dropped messages; totals count what matches",
    async () => {
      for (const expand of ["full", "messages"]) {
        const out = await okCall(host, "get", { id: c.id, expand });
        const dropped = (out.droppedOlderMessages as number | undefined) ?? 0;
        eq(out.truncated === true, dropped > 0, `${expand} truncated`);
        if (expand === "full") {
          eq((out.messages as unknown[]).length + dropped, out.totalMessages, "full count");
        }
      }
      const page = await okCall(host, "list", { limit: 1 });
      if (page.totalCount !== undefined) {
        assert(
          (page.totalCount as number) >= (page.conversations as unknown[]).length,
          "totalCount",
        );
      }
      const found = await okCall(host, "search", { query: c.fixtureText, limit: 1 });
      if (found.totalMatches !== undefined) {
        assert(
          (found.totalMatches as number) >= (found.results as unknown[]).length,
          "totalMatches",
        );
      }
    },
  );
}

/** Runs the cases only the whole contract can state; returns the conversation it seeded. */
async function fullSuite(h: Harness, opts: RunnerOptions): Promise<string | undefined> {
  const workspace = opts.workspace as string;
  const owner = opts.owner as string;
  const absentWs =
    workspace === "ws_ffffffffffffffff" ? "ws_eeeeeeeeeeeeeeee" : "ws_ffffffffffffffff";
  const [host, person, other, elsewhere] = await Promise.all([
    connect(opts, { workspace, owner, principal: "host" }),
    connect(opts, { workspace, owner, principal: "person" }),
    connect(opts, { workspace, owner: `${owner}_other`, principal: "host" }),
    connect(opts, { workspace: absentWs, owner, principal: "host" }),
  ]);
  const c: FullCtx = { h, opts, host, person, fixtureText: opts.fixtureText ?? "otters", id: "" };
  try {
    await fullBasics(c);
    await fullForbidden(c);
    await fullConventions(c);
    await fullWalls(c, other, elsewhere);
    await fullVocabulary(c);
    await fullClock(c);
    await fullMarkings(c, other);
    await fullProjections(c);
    await fullLifecycle(c);
    await fullDeleteWorkspace(c);
  } finally {
    await Promise.all([host, person, other, elsewhere].map((x) => x.close()));
  }
  return c.id || undefined;
}

// ── Public tools, as a person ────────────────────────────────────────────

async function publicSurface(h: Harness, opts: RunnerOptions, conn: Conn): Promise<void> {
  await h.run("tools/list matches the public tools' schemas", async () =>
    checkToolList(await conn.listTools(), PUBLIC_TOOLS),
  );
  if (opts.publicOnly) {
    await h.run("no private tool is listed", async () =>
      checkAbsent(await conn.listTools(), PRIVATE_TOOLS),
    );
    await h.run("a private tool called here is refused", async () => {
      let refused = false;
      try {
        refused = (await conn.call("events", { id: opts.fixture ?? ABSENT_ID })).isError === true;
      } catch {
        refused = true; // a JSON-RPC error refuses too
      }
      assert(refused, "events answered");
    });
  }
  await h.run("every public tool lists the document's annotations", async () =>
    checkAnnotations(await conn.listTools()),
  );
  await h.run(`lists ${UI_URI} as an MCP App`, async () => {
    const { resources } = await conn.client.listResources();
    const r = resources.find((x) => x.uri === UI_URI);
    assert(r, `not listed (listed: ${resources.map((x) => x.uri).join(", ") || "none"})`);
    eq(r.mimeType, MCP_APP_MIME, "listed mimeType");
  });
  await h.run(`reads ${UI_URI} as an MCP App`, async () => {
    const read = await conn.client.readResource({ uri: UI_URI });
    const first = read.contents[0] as { mimeType?: string; text?: string };
    eq(first.mimeType, MCP_APP_MIME, "read mimeType");
    assert(typeof first.text === "string" && /<html|<!doctype/i.test(first.text), "not HTML");
  });
  await h.run("an unknown resource is a JSON-RPC error", async () => {
    let threw = false;
    try {
      await conn.client.readResource({ uri: "ui://conversations/no-such-resource" });
    } catch {
      threw = true;
    }
    assert(threw, "did not throw");
  });
}

async function publicErrors(h: Harness, conn: Conn): Promise<void> {
  await h.run("get of an unknown id is conversation_not_found", async () => {
    expectPublicError(await conn.call("get", { id: ABSENT_ID }), "conversation_not_found");
  });
  await h.run("an omitted id outside a chat is no_current_conversation", async () => {
    expectPublicError(await conn.call("get", {}), "no_current_conversation");
  });
  await h.run("invalid arguments are invalid_input, refused before the handler", async () => {
    expectPublicError(await conn.call("update", {}), "invalid_input");
  });
  await h.run("public errors carry their code", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["get", { id: ABSENT_ID }, "conversation_not_found"],
      ["get", {}, "no_current_conversation"],
      ["update", {}, "invalid_input"],
    ];
    for (const [tool, args, code] of cases) {
      const got = errorBody(await conn.call(tool, args)).code;
      assert(got === code, `${tool} code: got ${String(got)} want ${code}`);
    }
  });
}

const SCOPE_CASES = [
  "tools/call with no workspace in scope is scope_missing",
  "another owner's list does not show the caller's conversations",
  "the conversation in scope is the one an omitted id names",
] as const;

async function publicScopeCases(h: Harness, opts: RunnerOptions, fixture: string | undefined) {
  if ((opts.carriage ?? "none") === "none") {
    for (const n of SCOPE_CASES) h.skip(n, "carriage none: the connection fixes one scope");
    return;
  }
  const as = async (ctx: Context, fn: (conn: Conn) => Promise<void>) => {
    const conn = await connect(opts, { ...ctx, principal: "person" });
    try {
      await fn(conn);
    } finally {
      await conn.close();
    }
  };
  await h.run(SCOPE_CASES[0], () =>
    as({ owner: opts.owner }, async (bare) =>
      expectPublicError(await bare.call("list", {}), "scope_missing"),
    ),
  );
  if (!fixture) {
    h.skip(SCOPE_CASES[1], "no fixture");
    h.skip(SCOPE_CASES[2], "no fixture");
    return;
  }
  await h.run(SCOPE_CASES[1], () =>
    as({ workspace: opts.workspace, owner: `${opts.owner}_other` }, async (other) => {
      const l = await okCall(other, "list", { limit: 200 });
      assert(!(l.conversations as Array<{ id: string }>).some((x) => x.id === fixture), "leaked");
    }),
  );
  await h.run(SCOPE_CASES[2], () =>
    as({ workspace: opts.workspace, owner: opts.owner, conversation: fixture }, async (inChat) => {
      const out = await okCall(inChat, "get", { expand: "metadata" });
      eq((out.metadata as { id: string }).id, fixture, "id");
    }),
  );
}

async function publicData(h: Harness, conn: Conn, fixture: string, text: string): Promise<void> {
  await h.run("list shows the conversation, with no host fact", async () => {
    const out = await okCall(conn, "list", { limit: 200 });
    const row = (out.conversations as Array<Record<string, unknown>>).find((x) => x.id === fixture);
    assert(row, "not listed");
    expectNoHostFacts(row, "list row");
  });
  await h.run("get returns its messages", async () => {
    const full = await okCall(conn, "get", { id: fixture, expand: "full" });
    assert(JSON.stringify(full.messages).includes(text), "fixture text missing");
    const meta = await okCall(conn, "get", { id: fixture, expand: "metadata" });
    eq((meta.metadata as { id: string }).id, fixture, "metadata id");
    await okCall(conn, "get", { id: fixture });
  });
  await h.run("search finds the fixture text", async () => {
    const out = await okCall(conn, "search", { query: text });
    assert(
      (out.results as Array<{ id: string }>).some((r) => r.id === fixture),
      "no hit",
    );
  });
  await h.run("export renders markdown and JSON", async () => {
    const md = (await okCall(conn, "export", { id: fixture, format: "markdown" })).content;
    assert(typeof md === "string" && md.includes(text), "markdown");
    const js = (await okCall(conn, "export", { id: fixture, format: "json" })).content;
    assert(Array.isArray(JSON.parse(String(js))), "json is not an array");
  });
  await h.run("stats totals the workspace", async () => {
    const out = await okCall(conn, "stats", { period: "all" });
    assert((out.totalConversations as number) >= 1, "totalConversations");
  });
  await h.run("list pages by opaque cursor without repeats", async () => {
    const seen: string[] = [];
    let cursor: unknown;
    for (let i = 0; i < 1000; i++) {
      const args: Record<string, unknown> = { limit: 1, ...(cursor ? { cursor } : {}) };
      const page = await okCall(conn, "list", args);
      seen.push(...(page.conversations as Array<{ id: string }>).map((x) => x.id));
      cursor = page.nextCursor;
      if (typeof cursor !== "string") break;
    }
    eq(seen.length, new Set(seen).size, "a conversation was listed twice");
    assert(seen.includes(fixture), "fixture never listed");
  });
  await h.run("update retitles; list shows the new title", async () => {
    const out = await okCall(conn, "update", { id: fixture, title: "Retitled by conformance" });
    eq(out.title, "Retitled by conformance", "update result");
    const l = await okCall(conn, "list", { limit: 200 });
    const row = (l.conversations as Array<Record<string, unknown>>).find((x) => x.id === fixture);
    eq(row?.title, "Retitled by conformance", "list title");
  });
}

async function publicSuite(
  h: Harness,
  opts: RunnerOptions,
  seeded: string | undefined,
): Promise<void> {
  const conn = await connect(opts, {
    workspace: opts.workspace,
    owner: opts.owner,
    principal: "person",
  });
  const fixture = opts.fixture ?? seeded;
  try {
    await publicSurface(h, opts, conn);
    await publicErrors(h, conn);
    await publicScopeCases(h, opts, fixture);
    if (fixture) await publicData(h, conn, fixture, opts.fixtureText ?? "otters");
    else h.skip("data cases", "no --fixture");
  } finally {
    await conn.close();
  }
}

// ── Entry points ─────────────────────────────────────────────────────────

/** Run every case the options allow: the whole contract, or with `publicOnly` the public tools. */
export async function runConformance(opts: RunnerOptions): Promise<CaseResult[]> {
  if (!opts.server) throw new Error("give --server <url>");
  const carriage = opts.carriage ?? "none";
  if (carriage !== "none" && (!opts.workspace || !opts.owner)) {
    throw new Error("--workspace and --owner are required unless --carriage is none");
  }
  if (!opts.publicOnly && carriage === "none") {
    throw new Error(
      "the whole contract states several scopes and both principals: use --carriage meta, " +
        "or check a host's door with --public-only",
    );
  }
  const results: CaseResult[] = [];
  const h = harness(opts, results);
  const seeded = opts.publicOnly ? undefined : await fullSuite(h, opts);
  await publicSuite(h, opts, seeded);
  return results;
}

function parseArgs(argv: string[]): RunnerOptions {
  const one = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const many = (name: string) =>
    argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1] as string] : []));
  const headers: Record<string, string> = {};
  for (const kv of many("header")) {
    const at = kv.indexOf("=");
    if (at <= 0) throw new Error(`--header wants k=v, got ${kv}`);
    headers[kv.slice(0, at)] = kv.slice(at + 1);
  }
  const bearerEnv = one("bearer-env");
  if (bearerEnv) {
    const token = process.env[bearerEnv];
    if (!token) throw new Error(`--bearer-env ${bearerEnv}: the variable is empty`);
    headers.authorization = `Bearer ${token}`;
  }
  const carriage = one("carriage") ?? "none";
  if (carriage !== "none" && carriage !== "meta") {
    throw new Error(`--carriage must be none or meta, got ${carriage}`);
  }
  return {
    server: one("server"),
    publicOnly: argv.includes("--public-only"),
    headers,
    carriage,
    workspace: one("workspace"),
    owner: one("owner"),
    protocolVersion: one("protocol-version"),
    toolPrefix: one("tool-prefix"),
    fixture: one("fixture"),
    fixtureText: one("fixture-text"),
    scratchWorkspace: one("scratch-workspace"),
    skip: many("skip"),
  };
}

async function main(): Promise<void> {
  let opts: RunnerOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  opts.log = (line) => process.stdout.write(`${line}\n`);
  let results: CaseResult[];
  try {
    results = await runConformance(opts);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  const count = (s: CaseStatus) => results.filter((r) => r.status === s).length;
  process.stdout.write(
    `\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped\n`,
  );
  process.exit(count("fail") > 0 ? 1 : 0);
}

if (import.meta.main) await main();
