#!/usr/bin/env bun
/**
 * Black-box conformance runner for `ai.nimblebrain.tasks` 1.2.
 *
 * It speaks only MCP (Streamable HTTP) to the URL it is given and reads only the contract's
 * published document (`schemas/contracts/tasks/v1/contract.json`: tools, visibility,
 * unattended and consent marking, schemas, errors). It imports no implementation code, so it
 * checks an implementation in any language.
 *
 *   bun --no-env-file contracts/tasks/runner/conformance.ts \
 *     --server <url> [--public-only] [transport options] [scope options]
 *
 * The runner plays the host. It states the host context on every call. Run consent is the
 * host's own record (CONTRACT.md §9), so the runner keeps none: it checks only that a
 * consent-marked call's result names the subject at the marking's pointer, and that
 * `begin_run` answers that subject as the run's `taskId` and the saving caller as its `ownerId`. It is the host's clock: the `now` it stamps on every call's host context (a person's calls too),
 * every `until` it sends, and every instant in an outcome come from a fake clock that starts
 * on 2031-03-01T00:00:00Z, never from the wall clock, so a decision or a record an
 * implementation takes on its own clock shows. The clock stands where the last host call
 * put it (`due`, `begin_run`, `offer_event` name their instant), and a person's call is
 * stamped with it.
 *
 * Modes.
 *   --server <url>          the implementation's MCP endpoint. Without --public-only every
 *                           tool is checked, public and private, under several scopes and
 *                           both principals; --carriage must be meta. An implementation is
 *                           conformant when this passes.
 *   --public-only           check only the public tools, as a person, and that no private
 *                           tool is listed or answers a call: how a host's agent-facing door
 *                           (its /mcp/<wsId>) is checked.
 *
 * Transport options. These say how this runner reaches an implementation; they are not part
 * of the contract.
 *   --header <k=v>          an extra header on every request (repeatable), such as the
 *                           host's credential for an HTTP server
 *   --bearer-env <VAR>      send `Authorization: Bearer $VAR`; the value is never printed
 *   --carriage <c>          how each call's scope and principal are stated:
 *                             none   the connection fixes both (a runtime's /mcp/<wsId>,
 *                                    whose principal is a person, and whose host stamps
 *                                    its own now, so the cases that need the runner's
 *                                    clock skip); --public-only only
 *                             meta   the host context on each call,
 *                                    params._meta["ai.nimblebrain/context"]
 *   --protocol-version <v>  pin this MCP revision instead of negotiating
 *   --tool-prefix <p>       the tools are listed as <p><tool>; only those are judged
 *
 * Scope options.
 *   --workspace <id>        the scope's workspace (required unless carriage is none)
 *   --owner <id>            the scope's owner (required unless carriage is none)
 *   --scratch-workspace <id>  a disposable workspace. The full run works in it and in
 *                           workspaces named `<id>-<case>`, one per group of cases, so
 *                           what `due` lists is only what the group made; each is purged
 *                           with delete_workspace when the run ends. Without it the run
 *                           flow cases skip.
 *   --skip <text>           skip every case whose name contains <text> (repeatable)
 *
 * Output: one line per case (`ok`, `FAIL`, `skip`), then a total. Exit 0 when no case
 * fails, 1 when one does, 2 on bad arguments.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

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

// ── The contract's document ──────────────────────────────────────────────

const CONTRACT_PATH = resolve(import.meta.dir, "../../../schemas/contracts/tasks/v1/contract.json");
const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";
const MCP_APP_MIME = "text/html;profile=mcp-app";
const SCREEN_URIS = ["ui://tasks/panel", "ui://tasks/card"] as const;
const DEFS_PREFIX = "#/$defs/";

type Obj = Record<string, unknown>;

interface SchemaRef {
  $ref: string;
}
/**
 * What a run consent admits (`scope`) and where a host reads what it records: JSON Pointers
 * into a call's result (`subject`) and arguments (`statedTools`).
 */
interface ConsentMarking {
  scope: string;
  subject: string;
  statedTools: string;
}
interface ContractTool {
  visibility: "public" | "private";
  unattended?: "allowed" | "refused";
  consent?: ConsentMarking;
  annotations?: Record<string, boolean>;
  input: SchemaRef;
  output: SchemaRef;
}
interface ContractDocument {
  $id: string;
  contract: string;
  version: string;
  tools: Record<string, ContractTool>;
  errors: {
    public: Array<{ code: string }>;
    private: Array<{ code: string }>;
  };
  $defs: Record<string, Obj>;
}

const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as ContractDocument;
const toolsWhere = (keep: (t: ContractTool) => boolean) =>
  Object.entries(CONTRACT.tools)
    .filter(([, t]) => keep(t))
    .map(([name]) => name);

export const PUBLIC_TOOLS: readonly string[] = toolsWhere((t) => t.visibility === "public");
export const PRIVATE_TOOLS: readonly string[] = toolsWhere((t) => t.visibility === "private");
const REFUSED_PUBLIC = toolsWhere((t) => t.visibility === "public" && t.unattended === "refused");

const PRIVATE_CODES = new Set(CONTRACT.errors.private.map((e) => e.code));
const PUBLIC_CODES = new Set(CONTRACT.errors.public.map((e) => e.code));

function defKey(ref: string): string {
  if (!ref.startsWith(DEFS_PREFIX)) throw new Error(`unsupported $ref ${ref}`);
  return ref.slice(DEFS_PREFIX.length);
}

/** The `$defs` keys a schema refers to as `#/$defs/<name>`. */
function sharedRefs(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) sharedRefs(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$ref" && typeof v === "string" && v.startsWith(DEFS_PREFIX)) {
        into.add(v.slice(DEFS_PREFIX.length));
      } else {
        sharedRefs(v, into);
      }
    }
  }
  return into;
}

/**
 * A tool's schema as a server lists it: the `$defs` entry its `$ref` names, with the shared
 * `$defs` it refers to bundled beside it (CONTRACT.md §1). A public schema refers to none.
 */
export function contractSchema(tool: string, kind: "input" | "output"): Obj {
  const entry = CONTRACT.tools[tool];
  if (!entry) throw new Error(`the contract has no tool "${tool}"`);
  const schema = CONTRACT.$defs[defKey(entry[kind].$ref)];
  if (!schema) throw new Error(`${tool} ${kind} schema is missing`);
  const names = sharedRefs(schema);
  if (names.size === 0) return schema;
  const defs: Record<string, Obj> = {};
  for (const name of names) defs[name] = CONTRACT.$defs[name] ?? {};
  return { ...schema, $defs: defs };
}

// The whole document goes to Ajv, so a value is validated through the tool's own `$ref`.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(CONTRACT);

function validateAt(ref: string, value: unknown, what: string): void {
  const validate = ajv.getSchema(new URL(ref, CONTRACT.$id).href);
  if (!validate) throw new Error(`${ref} does not resolve in the contract`);
  if (!validate(value)) {
    throw new Error(`${what} fails its schema: ${ajv.errorsText(validate.errors)}`);
  }
}

function validateOutput(tool: string, value: unknown): void {
  const entry = CONTRACT.tools[tool];
  if (!entry) throw new Error(`the contract has no tool "${tool}"`);
  validateAt(entry.output.$ref, value, `${tool} output`);
}

// ── Assertions ───────────────────────────────────────────────────────────

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
/** JSON with object keys sorted, so key order never decides equality; `undefined` reads as itself. */
function canonical(v: unknown): string {
  if (v === undefined) return "undefined";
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
function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function obj(v: unknown, what: string): Obj {
  assert(isObj(v), `${what} is not an object`);
  return v;
}
function list(v: unknown, what: string): Obj[] {
  assert(Array.isArray(v) && v.every(isObj), `${what} is not an array of objects`);
  return v;
}
function str(v: unknown, what: string): string {
  assert(typeof v === "string", `${what} is not a string`);
  return v;
}

// ── The fake host clock ──────────────────────────────────────────────────

/** The host's clock starts here, far from any wall clock. */
export const CLOCK_START = Date.UTC(2031, 2, 1, 0, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(ms).toISOString();

/**
 * Where the fake clock stands: the `now` stamped on a call whose context names none of its
 * own. Each run starts it at `CLOCK_START`; a host call naming an instant moves it there.
 */
const hostClock = { now: CLOCK_START };

// ── What the whole run watches ───────────────────────────────────────────

/**
 * Facts gathered from every answer, judged by the closing cases: task content must never
 * leak, every error must be from the closed lists, and `due`'s `cancel` must
 * only ever name runs the host began and has not ended.
 */
interface Audit {
  markers: Set<string>;
  noticeLeaks: string[];
  errorViolations: string[];
  begun: Map<string, Set<string>>;
  ended: Map<string, Set<string>>;
  cancelViolations: string[];
  /** Calls whose answer was checked by the audit, so a closing case is not vacuous. */
  calls: number;
}

function newAudit(): Audit {
  return {
    markers: new Set(),
    noticeLeaks: [],
    errorViolations: [],
    begun: new Map(),
    ended: new Map(),
    cancelViolations: [],
    calls: 0,
  };
}

function setOf(map: Map<string, Set<string>>, key: string): Set<string> {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
}

// ── Connections ──────────────────────────────────────────────────────────

/** The host context one connection's calls carry. */
interface Context {
  workspace?: string;
  owner?: string;
  principal?: Principal;
  unattended?: boolean;
  /** The instant stamped as `now`, instead of where the fake clock stands. */
  now?: number;
  /** The context's `contractVersion`: the document's version when absent, none when `false`. */
  contractVersion?: string | false;
}

/** A per-call change to the context: `null` removes a field, `noNow` stamps no `now`. */
type Over = { [K in keyof Context]?: Context[K] | null } & { noNow?: boolean };

interface CallResult {
  isError?: boolean;
  structuredContent?: Obj;
  content?: Array<{ type: string; text?: string }>;
}

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

/** One MCP client under one context; views share the client under another context. */
interface Conn {
  ctx: Context;
  client: Client;
  call(tool: string, args: Obj, over?: Over): Promise<CallResult>;
  listTools(): Promise<ListedTool[]>;
  /** The same client, calling under a context changed by `patch`. */
  as(patch: Over): Conn;
  close(): Promise<void>;
}

const RESOURCE_METHODS = new Set([
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "subscriptions/listen",
]);

function merged(ctx: Context, over: Over = {}): Context {
  const out: Record<string, unknown> = { ...ctx };
  for (const [k, v] of Object.entries(over)) {
    if (k === "noNow") continue;
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out as Context;
}

/** The host context object as the host stamps it on a call, `now` included. */
function contextObject(ctx: Context, noNow = false): Obj {
  return {
    ...(ctx.workspace ? { workspaceId: ctx.workspace } : {}),
    ...(ctx.owner ? { ownerId: ctx.owner } : {}),
    ...(ctx.principal ? { principal: ctx.principal } : {}),
    ...(ctx.unattended !== undefined ? { unattended: ctx.unattended } : {}),
    ...(noNow ? {} : { now: at(ctx.now ?? hostClock.now) }),
    ...(ctx.contractVersion === false
      ? {}
      : { contractVersion: ctx.contractVersion ?? CONTRACT.version }),
  };
}

/** The value a JSON Pointer (RFC 6901) names in `value`, or undefined when it names none. */
function pointerValue(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith("/")) return pointer === "" ? value : undefined;
  let node: unknown = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return undefined;
    node = (node as Obj)[key];
  }
  return node;
}

/**
 * The subject a successful call to a consent-marked tool names (CONTRACT.md §9), or null when
 * a host records no consent for it: the arguments state no tools, or the result names no task.
 */
export function consentSubject(marking: ConsentMarking, args: Obj, result: unknown): string | null {
  const stated = pointerValue(args, marking.statedTools);
  if (!Array.isArray(stated) || stated.length === 0) return null;
  const subject = pointerValue(result, marking.subject);
  return typeof subject === "string" && subject.length > 0 ? subject : null;
}

/**
 * The fetch a connection uses: the transport's headers, and, for the resource methods whose
 * client API takes no `_meta` of ours (`resources/read`, `resources/subscribe`,
 * `subscriptions/listen`), the host context merged into the request's `params._meta`.
 */
function hostFetch(
  headers: Record<string, string>,
  resourceCtx: () => Context | undefined,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    const h = new Headers(init?.headers);
    for (const [k, v] of Object.entries(headers)) h.set(k, v);
    let body = init?.body;
    const ctx = resourceCtx();
    if (ctx && typeof body === "string") body = withResourceContext(body, ctx);
    return fetch(input, { ...init, headers: h, ...(body !== undefined ? { body } : {}) });
  };
}

function withResourceContext(body: string, ctx: Context): string {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return body;
  }
  if (!isObj(message) || typeof message.method !== "string") return body;
  if (!RESOURCE_METHODS.has(message.method)) return body;
  const params = isObj(message.params) ? message.params : {};
  const meta = isObj(params._meta) ? params._meta : {};
  return JSON.stringify({
    ...message,
    params: { ...params, _meta: { ...meta, [HOST_CONTEXT_META_KEY]: contextObject(ctx) } },
  });
}

async function newClient(opts: RunnerOptions, resourceCtx: () => Context | undefined) {
  const client = new Client(
    { name: "tasks-contract-conformance", version: "1.0.0" },
    {
      versionNegotiation: { mode: opts.protocolVersion ? { pin: opts.protocolVersion } : "auto" },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(opts.server as string), {
      fetch: hostFetch(opts.headers ?? {}, resourceCtx),
    }),
  );
  return client;
}

function makeConn(opts: RunnerOptions, client: Client, ctx: Context, audit: Audit): Conn {
  const carriage = opts.carriage ?? "none";
  const prefix = opts.toolPrefix ?? "";
  const raw = async (tool: string, args: Obj, c: Context, noNow = false) => {
    const meta =
      carriage === "meta" ? { [HOST_CONTEXT_META_KEY]: contextObject(c, noNow) } : undefined;
    const r = (await client.callTool({
      name: `${prefix}${tool}`,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    })) as CallResult;
    auditAnswer(audit, tool, r, c.workspace ?? "");
    return r;
  };
  const conn: Conn = {
    ctx,
    client,
    call: async (tool, args, over) => {
      const c = merged(ctx, over);
      return raw(tool, args, c, over?.noNow);
    },
    listTools: async () =>
      ((await client.listTools()).tools as ListedTool[])
        .filter((t) => t.name.startsWith(prefix))
        .map((t) => ({ ...t, name: t.name.slice(prefix.length) })),
    as: (patch) => makeConn(opts, client, merged(ctx, patch), audit),
    close: () => client.close(),
  };
  return conn;
}

async function connect(opts: RunnerOptions, ctx: Context, audit: Audit): Promise<Conn> {
  const carriage = opts.carriage ?? "none";
  const client = await newClient(opts, () => (carriage === "meta" ? ctx : undefined));
  return makeConn(opts, client, ctx, audit);
}

// ── The audit of every answer ────────────────────────────────────────────

function firstText(r: CallResult): string {
  return r.content?.find((c) => c.type === "text")?.text ?? "";
}

function auditAnswer(audit: Audit, tool: string, r: CallResult, workspace: string): void {
  audit.calls++;
  if (r.isError) auditError(audit, tool, r);
  else auditSuccess(audit, tool, r, workspace);
}

function auditError(audit: Audit, tool: string, r: CallResult): void {
  let body: unknown;
  try {
    body = JSON.parse(firstText(r));
  } catch {
    audit.errorViolations.push(`${tool}: error text is not JSON {code, error}`);
    return;
  }
  if (!isObj(body) || typeof body.code !== "string" || typeof body.error !== "string") {
    audit.errorViolations.push(`${tool}: error is not {code, error}`);
    return;
  }
  const visibility = CONTRACT.tools[tool]?.visibility ?? "public";
  if (visibility === "private") {
    if (!PRIVATE_CODES.has(body.code)) {
      audit.errorViolations.push(`${tool}: ${body.code} is not in errors.private`);
    }
    return;
  }
  if (!PUBLIC_CODES.has(body.code)) {
    audit.errorViolations.push(`${tool}: ${body.code} is not in errors.public`);
  }
}

function auditSuccess(audit: Audit, tool: string, r: CallResult, workspace: string): void {
  const out = r.structuredContent;
  if (!out) return;
  auditNotices(audit, tool, out);
  if (tool === "begin_run" && out.decision === "run" && typeof out.runId === "string") {
    setOf(audit.begun, workspace).add(out.runId);
  }
  if (tool === "due") auditCancel(audit, out, workspace);
}

function auditNotices(audit: Audit, tool: string, out: Obj): void {
  for (const notice of Array.isArray(out.notices) ? out.notices : []) {
    const text = JSON.stringify(notice);
    const leaked = [...audit.markers].filter((m) => text.includes(m));
    for (const m of leaked) audit.noticeLeaks.push(`${tool} notice carries "${m}"`);
  }
}

function auditCancel(audit: Audit, out: Obj, workspace: string): void {
  const begun = setOf(audit.begun, workspace);
  const ended = setOf(audit.ended, workspace);
  for (const id of Array.isArray(out.cancel) ? out.cancel : []) {
    if (typeof id !== "string" || !begun.has(id) || ended.has(id)) {
      audit.cancelViolations.push(`due cancel named ${String(id)}, not a begun, unended run`);
    }
  }
}

// ── Calls ────────────────────────────────────────────────────────────────

/** A success's payload, checked against the tool's output schema. */
async function okCall(conn: Conn, tool: string, args: Obj, over?: Over): Promise<Obj> {
  const r = await conn.call(tool, args, over);
  if (r.isError) throw new Error(`${tool}: tool error: ${firstText(r).slice(0, 300)}`);
  assert(r.structuredContent, `${tool}: no structuredContent`);
  validateOutput(tool, r.structuredContent);
  return r.structuredContent;
}

function errorBody(r: CallResult): { code?: string; error?: string } {
  assert(r.isError === true, `expected an error, got ${JSON.stringify(r).slice(0, 200)}`);
  return JSON.parse(firstText(r) || "{}") as { code?: string; error?: string };
}

function expectCode(r: CallResult, code: string, what: string): void {
  const got = errorBody(r).code;
  assert(got === code, `${what}: code ${String(got)}, want ${code}`);
}

/**
 * A public error with `code`, from `errors.public`. Its `error` is free text, so only its
 * presence is checked: `code` is the API.
 */
function expectPublicError(r: CallResult, code: string, what: string): void {
  const { code: got, error } = errorBody(r);
  assert(got === code, `${what}: code ${String(got)}, want ${code}`);
  assert(typeof error === "string", `${what}: error is not text`);
}

/**
 * A private tool's answer to a caller that is not `host`: `forbidden`, whatever else is wrong
 * with the call (CONTRACT.md §3). Throws on any other answer, including a success.
 */
export function expectForbidden(r: CallResult, what: string): void {
  if (r.isError !== true) throw new Error(`${what}: a non-host call succeeded`);
  const { code } = JSON.parse(firstText(r) || "{}") as { code?: string };
  if (code !== "forbidden") throw new Error(`${what}: code ${String(code)}, want forbidden`);
}

/** A JSON-RPC error with `code` and, when given, `data.code`. */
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
    const data = isObj(e.data) ? e.data.code : undefined;
    assert(data === dataCode, `data.code ${String(data)}, want ${dataCode}`);
  }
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
 * Every named contract tool is listed with the document's schemas, the private ones with the
 * shared `$defs` they refer to bundled beside them (CONTRACT.md §1).
 */
export function checkToolList(tools: ListedTool[], names: readonly string[]): void {
  const listed = new Set(tools.map((t) => t.name));
  const missing = names.filter((n) => !listed.has(n));
  assert(missing.length === 0, `missing contract tools: ${missing.join(", ")}`);
  const wanted = new Set(names);
  for (const t of tools.filter((x) => wanted.has(x.name))) {
    eq(t.inputSchema, contractSchema(t.name, "input"), `${t.name} inputSchema`);
    eq(t.outputSchema, contractSchema(t.name, "output"), `${t.name} outputSchema`);
    assert(t.description && t.description.length > 0, `${t.name} has no description`);
  }
}

/** None of the named tools is listed: a host's agent-facing door hides the private tools. */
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

// ── Fixtures ─────────────────────────────────────────────────────────────

let serial = 0;
/** A distinctive string, registered as task content that no notice may carry. */
function marker(audit: Audit, what: string): string {
  const m = `zq${what}${(++serial).toString(36)}x${Math.random().toString(36).slice(2, 8)}`;
  audit.markers.add(m);
  return m;
}
function taskName(audit: Audit, what: string): string {
  return `Conformance ${what} ${marker(audit, "name")}`;
}

/** A task's id: minted by the implementation, in the grammar every contract's ids share. */
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Create a task as `person` (every tool, unless the manifest names its own) and answer its id. */
async function createTask(person: Conn, manifest: Obj, body: string, over?: Over): Promise<string> {
  const withTools = "allowedTools" in manifest ? manifest : { ...manifest, allowedTools: ["*"] };
  const out = await okCall(person, "create", { manifest: withTools, body }, over);
  const id = str(obj(out.task, "task").id, "task.id");
  assert(TASK_ID.test(id), `task id ${id} is outside ^[a-z0-9][a-z0-9_-]{0,63}$`);
  return id;
}

/** An inline one-off's definition, running with every tool unless it names its own. */
function inline(body: string, manifest: Obj = {}): Obj {
  return { body, manifest: { allowedTools: ["*"], ...manifest } };
}

interface Outcome {
  start: number;
  end?: number;
  output?: string;
  stop?: string;
  error?: Obj;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  extra?: Obj;
}

/** One row of an outcome's tool usage, within the usage report schema's bounds. */
const TOOL_USAGE_ROW: Obj = {
  server: "acme-search",
  meter: "search.request",
  unit: "request",
  quantity: "3",
  cost: { amount: "0.0042", unit: "USD" },
  entries: 3,
  unpricedEntries: 0,
};

/** A `run_outcome`, every instant from the fake clock. */
function outcome(o: Outcome): Obj {
  return {
    startedAt: at(o.start),
    endedAt: at(o.end ?? o.start + 1000),
    output: o.output ?? "",
    stopReason: o.stop ?? "complete",
    ...(o.error ? { error: o.error } : {}),
    usage: { inputTokens: o.inputTokens ?? 10, outputTokens: o.outputTokens ?? 5 },
    costUsd: o.cost ?? 0,
    toolCalls: [],
    filesWritten: [],
    ...(o.extra ?? {}),
  };
}

interface Occurrence {
  key: string;
  ref: string;
  notBefore?: string;
}

/** The host's side of the run flow, in one workspace. */
interface Host {
  conn: Conn;
  due(now: number, until: number, extra?: Obj): Promise<Obj>;
  /** Every page of one listing. */
  dueAll(
    now: number,
    until: number,
  ): Promise<{ occurrences: Occurrence[]; cancel: string[]; nextAt: unknown }>;
  begin(ref: string, token: number, now: number): Promise<Obj>;
  end(runId: string, token: number, o: Obj): Promise<Obj>;
}

function hostOf(conn: Conn, audit: Audit): Host {
  const ws = conn.ctx.workspace ?? "";
  const host: Host = {
    conn,
    due: (now, until, extra = {}) => {
      hostClock.now = now;
      return okCall(conn, "due", { until: at(until), ...extra });
    },
    dueAll: async (now, until) => {
      const occurrences: Occurrence[] = [];
      let cancel: string[] = [];
      let nextAt: unknown;
      let cursor: unknown;
      for (let i = 0; i < 1000; i++) {
        const page = await host.due(now, until, typeof cursor === "string" ? { cursor } : {});
        occurrences.push(...list(page.occurrences, "occurrences").map(toOccurrence));
        cancel = Array.isArray(page.cancel) ? page.cancel.map(String) : [];
        nextAt = page.nextAt;
        cursor = page.nextCursor;
        if (typeof cursor !== "string") break;
      }
      return { occurrences, cancel, nextAt };
    },
    begin: (ref, token, now) => {
      hostClock.now = now;
      return okCall(conn, "begin_run", { ref, token });
    },
    end: async (runId, token, o) => {
      const out = await okCall(conn, "end_run", { runId, token, outcome: o });
      setOf(audit.ended, ws).add(runId);
      return out;
    },
  };
  return host;
}

function toOccurrence(o: Obj): Occurrence {
  return {
    key: str(o.key, "occurrence.key"),
    ref: str(o.ref, "occurrence.ref"),
    ...(typeof o.notBefore === "string" ? { notBefore: o.notBefore } : {}),
  };
}

/** The occurrences in `after` whose key is not in `before`. */
function fresh(before: Occurrence[], after: Occurrence[]): Occurrence[] {
  const seen = new Set(before.map((o) => o.key));
  return after.filter((o) => !seen.has(o.key));
}

/** Run `fn` and answer the occurrences it made, listed by a `due` at `now`. */
async function occurrencesOf(host: Host, now: number, fn: () => Promise<unknown>) {
  const before = (await host.dueAll(now, now + DAY)).occurrences;
  await fn();
  return fresh(before, (await host.dueAll(now, now + DAY)).occurrences);
}

/** Ask for a run of `taskId` and answer its id and its one occurrence. */
async function requestRun(
  host: Host,
  person: Conn,
  taskId: string,
  now: number,
  args: Obj = {},
): Promise<{ runId: string; occ: Occurrence }> {
  let runId = "";
  const made = await occurrencesOf(host, now, async () => {
    runId = str((await okCall(person, "run", { taskId, ...args })).runId, "runId");
  });
  assert(made.length === 1, `run made ${made.length} occurrences, want 1`);
  return { runId, occ: made[0] as Occurrence };
}

/** Begin an occurrence that must answer a run, and answer that run answer. */
async function beginRun(host: Host, occ: Occurrence, token: number, now: number): Promise<Obj> {
  const answer = await host.begin(occ.ref, token, now);
  assert(answer.decision === "run", `begin_run answered ${JSON.stringify(answer).slice(0, 200)}`);
  return answer;
}

async function runResult(conn: Conn, runId: string): Promise<Obj> {
  return okCall(conn, "run_result", { runId });
}
/** A run's `execution`: how it ended, or that it has not. A screen words a run from it and its verdict. */
async function execution(conn: Conn, runId: string): Promise<string> {
  return String(obj((await runResult(conn, runId)).run, "run").execution);
}

// ── The full run's context ───────────────────────────────────────────────

interface FullCtx {
  h: Harness;
  opts: RunnerOptions;
  audit: Audit;
  /** The one client every tool call goes through; views state each call's context. */
  base: Conn;
  /** Workspaces this run made, purged when it ends. */
  made: string[];
}

/** A host and a person in a fresh workspace for `label`. */
function scenario(c: FullCtx, label: string, owner = c.opts.owner as string) {
  hostClock.now = CLOCK_START;
  const workspace = `${c.opts.scratchWorkspace}-${label}`;
  if (!c.made.includes(workspace)) c.made.push(workspace);
  const host = hostOf(c.base.as({ workspace, owner, principal: "host" }), c.audit);
  const person = c.base.as({ workspace, owner, principal: "person" });
  return { workspace, host, person };
}

// ── Basics: the surface, the principal rule, unattended, scope ───────────

async function surfaceCases(c: FullCtx, host: Conn): Promise<void> {
  const { h } = c;
  await h.run("tools/list as host matches the contract schemas", async () =>
    checkToolList(await host.listTools(), [...PUBLIC_TOOLS, ...PRIVATE_TOOLS]),
  );
  await h.run("every tool lists the document's annotations", async () =>
    checkAnnotations(await host.listTools()),
  );
  await h.run("an unknown tool is unknown_tool", async () => {
    expectPublicError(await host.call("no_such_tool", {}), "unknown_tool", "no_such_tool");
  });
  await screenCases(h, host);
}

async function screenCases(h: Harness, conn: Conn): Promise<void> {
  await h.run("lists and reads the screen as MCP Apps", async () => {
    const { resources } = await conn.client.listResources();
    for (const uri of SCREEN_URIS) {
      const r = resources.find((x) => x.uri === uri);
      assert(r, `${uri} not listed (listed: ${resources.map((x) => x.uri).join(", ")})`);
      eq(r.mimeType, MCP_APP_MIME, `${uri} listed mimeType`);
      const read = await conn.client.readResource({ uri }, { cacheMode: "bypass" });
      const first = read.contents[0] as { mimeType?: string; text?: string };
      eq(first.mimeType, MCP_APP_MIME, `${uri} read mimeType`);
      assert(typeof first.text === "string" && /<html|<!doctype/i.test(first.text), "not HTML");
    }
  });
  await h.run("an unknown resource is a JSON-RPC error", async () => {
    let threw = false;
    try {
      await conn.client.readResource(
        { uri: "ui://tasks/no-such-resource" },
        { cacheMode: "bypass" },
      );
    } catch {
      threw = true;
    }
    assert(threw, "did not throw");
  });
}

/** Plausible arguments for every private tool, so only the principal decides the answer. */
function privateArgs(now: number): Record<string, Obj> {
  return {
    due: { until: at(now + DAY) },
    begin_run: { ref: "ref", token: 1 },
    end_run: {
      runId: "run_absent",
      token: 1,
      outcome: outcome({ start: now }),
    },
    offer_event: {
      taskId: "absent",
      event: {
        id: "e1",
        source: "conformance",
        name: "ping",
        level: "info",
        title: "t",
        receivedAt: at(now),
      },
    },
    record_delivery: {
      runId: "run_absent",
      index: 0,
      tool: "mail__send_to_me",
      status: "delivered",
      attempts: 1,
    },
    delete_runs: { endedBefore: at(now) },
    delete_workspace: {},
  };
}

async function forbiddenCases(c: FullCtx): Promise<void> {
  const { h } = c;
  const { host, person } = scenario(c, "forbidden");
  const now = CLOCK_START;
  let taskId = "";
  await h.run(
    "every private tool answers a person with forbidden and changes nothing",
    async () => {
      taskId = await createTask(
        person,
        { name: taskName(c.audit, "forbidden"), schedule: { intervalMs: HOUR } },
        "kept",
      );
      const args = privateArgs(now);
      for (const tool of PRIVATE_TOOLS) {
        expectForbidden(await person.call(tool, args[tool] ?? {}), tool);
      }
      await okCall(person, "status", { taskId });
      const due = await host.dueAll(now, now + DAY);
      assert(due.occurrences.length === 1, `the task's occurrence is gone or doubled`);
    },
  );
  await h.run(
    "a private tool is never reachable from a run: an unattended call is forbidden",
    async () => {
      const run = person.as({ unattended: true });
      const args = privateArgs(now);
      for (const tool of PRIVATE_TOOLS)
        expectForbidden(await run.call(tool, args[tool] ?? {}), tool);
      const due = await host.dueAll(now, now + DAY);
      assert(due.occurrences.length === 1, `the task's occurrence is gone or doubled`);
    },
  );
  await h.run("a call that names no principal is not host", async () => {
    const anon = host.conn.as({ principal: null });
    const args = privateArgs(now);
    for (const tool of PRIVATE_TOOLS)
      expectForbidden(await anon.call(tool, args[tool] ?? {}), tool);
  });
  await h.run("forbidden comes before the input and the scope", async () => {
    for (const tool of PRIVATE_TOOLS) {
      expectForbidden(await person.call(tool, { nonsense: true }), `${tool} with invalid input`);
      const bare = person.as({ workspace: null, owner: null });
      expectForbidden(await bare.call(tool, privateArgs(now)[tool] ?? {}), `${tool} unscoped`);
    }
  });
}

/** Arguments for each refused public tool that would otherwise succeed or name a real thing. */
function refusedArgs(taskId: string, runId: string, batchId: string): Record<string, Obj> {
  return {
    create: { manifest: { name: `Unattended ${serial++}`, allowedTools: ["*"] }, body: "nope" },
    update: { taskId, body: "rewritten" },
    delete: { taskId },
    run: { taskId },
    cancel: { runId },
    run_batch: { taskId, items: [1] },
    batch_control: { batchId, action: "cancel" },
  };
}

async function unattendedCases(c: FullCtx): Promise<void> {
  const { h } = c;
  const { host, person } = scenario(c, "unattended");
  await h.run(
    "every refused public tool answers an unattended call unattended_refused",
    async () => {
      const taskId = await createTask(person, { name: taskName(c.audit, "unattended") }, "body");
      const runId = str((await okCall(person, "run", { taskId })).runId, "runId");
      const batch = obj((await okCall(person, "run_batch", { taskId, items: [1] })).batch, "batch");
      const run = person.as({ unattended: true });
      const args = refusedArgs(taskId, runId, String(batch.id));
      for (const tool of REFUSED_PUBLIC) {
        expectPublicError(await run.call(tool, args[tool] ?? {}), "unattended_refused", tool);
      }
      const status = obj((await okCall(person, "status", { taskId })).task, "task");
      eq(status.body, "body", "the task's body");
      eq(await execution(person, runId), "queued", "the run");
      const listed = list((await okCall(person, "list", { kind: "all" })).tasks, "tasks");
      assert(
        listed.some((t) => t.id === taskId),
        "the task was deleted",
      );
      eq(
        obj((await okCall(person, "batch", { batchId: batch.id })).batch, "batch").state,
        "running",
        "batch",
      );
      await host.dueAll(CLOCK_START, CLOCK_START + DAY);
    },
  );
  await h.run(
    "a definition whose allowedTools names only refused tools is invalid_input",
    async () => {
      const refused = REFUSED_PUBLIC.map((tool) => `tasks__${tool}`);
      for (const tool of ["create", "run"] as const) {
        for (const entry of [...refused, "tasks__batch_*"]) {
          const manifest = {
            name: taskName(c.audit, `unrunnable ${entry}`),
            allowedTools: [entry],
          };
          const args =
            tool === "create" ? { manifest, body: "x" } : { definition: { manifest, body: "x" } };
          expectPublicError(await person.call(tool, args), "invalid_input", `${tool} ${entry}`);
        }
      }
      const taskId = await createTask(
        person,
        { name: taskName(c.audit, "runnable tools"), allowedTools: ["tasks__*", "other__create"] },
        "x",
      );
      expectPublicError(
        await person.call("update", { taskId, manifest: { allowedTools: ["tasks__cancel"] } }),
        "invalid_input",
        "update",
      );
      eq(
        obj((await okCall(person, "status", { taskId })).task, "task").allowedTools,
        ["tasks__*", "other__create"],
        "the task's allowedTools after a refused update",
      );
    },
  );
  await h.run("tools allowed unattended still answer an unattended call", async () => {
    const run = person.as({ unattended: true });
    for (const [tool, args] of [
      ["list", {}],
      ["runs", {}],
      ["upcoming", {}],
      ["stats", {}],
      ["batches", {}],
    ] as const) {
      await okCall(run, tool, args);
    }
  });
}

async function scopeCases(c: FullCtx): Promise<void> {
  const { h } = c;
  const { host, person } = scenario(c, "scope");
  await h.run("a public call with no workspace or no owner is scope_missing", async () => {
    expectPublicError(await person.call("list", {}, { workspace: null }), "scope_missing", "list");
    expectPublicError(await person.call("list", {}, { owner: null }), "scope_missing", "list");
    const create = { manifest: { name: "Unscoped", allowedTools: ["*"] }, body: "x" };
    expectPublicError(
      await person.call("create", create, { owner: null }),
      "scope_missing",
      "create",
    );
  });
  await h.run("a private call with no workspace is scope_missing", async () => {
    const args = privateArgs(CLOCK_START);
    for (const tool of ["due", "begin_run", "end_run", "delete_runs", "delete_workspace"]) {
      expectCode(
        await host.conn.call(tool, args[tool] ?? {}, { workspace: null }),
        "scope_missing",
        tool,
      );
    }
  });
  await h.run("a call with no now in its context is scope_missing and writes nothing", async () => {
    const name = taskName(c.audit, "nowless");
    const create = { manifest: { name, allowedTools: ["*"] }, body: "x" };
    expectPublicError(
      await person.call("create", create, { noNow: true }),
      "scope_missing",
      "create",
    );
    expectPublicError(await person.call("list", {}, { noNow: true }), "scope_missing", "list");
    const args = privateArgs(CLOCK_START);
    for (const tool of PRIVATE_TOOLS) {
      const owned = tool === "offer_event";
      const conn = owned ? host.conn.as({ owner: c.opts.owner }) : host.conn;
      expectCode(await conn.call(tool, args[tool] ?? {}, { noNow: true }), "scope_missing", tool);
    }
    const tasks = list((await okCall(person, "list", {})).tasks, "tasks");
    assert(!tasks.some((t) => t.name === name), "a create with no now saved its task");
  });
  await h.run("offer_event with no owner is scope_missing", async () => {
    const args = privateArgs(CLOCK_START).offer_event ?? {};
    expectCode(
      await host.conn.call("offer_event", args, { owner: null }),
      "scope_missing",
      "offer_event",
    );
  });
  await h.run("invalid arguments are invalid_input", async () => {
    expectPublicError(await person.call("create", {}), "invalid_input", "create");
    expectPublicError(await person.call("status", { taskId: 7 }), "invalid_input", "status");
    const extra = { manifest: { name: "Extra", surprise: true }, body: "x" };
    expectPublicError(await person.call("create", extra), "invalid_input", "create");
    expectCode(await host.conn.call("due", {}), "invalid_input", "due");
  });
  await h.run("every private input is closed: an unknown field is invalid_input", async () => {
    const args = privateArgs(CLOCK_START);
    for (const tool of PRIVATE_TOOLS) {
      const conn = tool === "offer_event" ? host.conn.as({ owner: c.opts.owner }) : host.conn;
      for (const extra of [{ surprise: true }, { version: CONTRACT.version }]) {
        expectCode(
          await conn.call(tool, { ...(args[tool] ?? {}), ...extra }),
          "invalid_input",
          `${tool} with ${Object.keys(extra)[0]}`,
        );
      }
    }
  });
  await h.run(
    "an offered event's title, subject and body are at most 8000 characters",
    async () => {
      const offer = privateArgs(CLOCK_START).offer_event ?? {};
      const conn = host.conn.as({ owner: c.opts.owner });
      for (const field of ["title", "subject", "body"]) {
        const event = { ...(offer.event as Obj), [field]: "x".repeat(8001) };
        expectCode(
          await conn.call("offer_event", { ...offer, event }),
          "invalid_input",
          `offer_event with a ${field} of 8001`,
        );
      }
    },
  );
  await h.run("a definition's outputSchema is at most 64 KiB serialized", async () => {
    const outputSchema = { type: "object", description: "d".repeat(64 * 1024) };
    const name = taskName(c.audit, "large schema");
    expectPublicError(
      await person.call("create", {
        manifest: { name, allowedTools: ["*"], outputSchema },
        body: "x",
      }),
      "invalid_input",
      "create",
    );
    const tasks = list((await okCall(person, "list", {})).tasks, "tasks");
    assert(!tasks.some((t) => t.name === name), "the oversized definition was saved");
  });
  await h.run(
    "contractVersion: a call the server does not meet is refused version_unsupported",
    async () => {
      const [major, minor] = CONTRACT.version.split(".").map(Number);
      const until = { until: at(CLOCK_START) };
      for (const contractVersion of [`${major}.${(minor ?? 0) + 1}`, `${(major ?? 0) + 1}.0`]) {
        const unmet = host.conn.as({ contractVersion });
        await expectRpcError(() => unmet.call("due", until), -32602, "version_unsupported");
        await expectRpcError(() => unmet.call("list", {}), -32602, "version_unsupported");
      }
      await okCall(host.conn.as({ contractVersion: false }), "due", until);
    },
  );
}

// ── Walls ────────────────────────────────────────────────────────────────

async function wallCases(c: FullCtx): Promise<void> {
  const { h } = c;
  const { workspace, host, person } = scenario(c, "walls");
  await h.run("another owner and another workspace see nothing", async () => {
    const taskId = await createTask(person, { name: taskName(c.audit, "walls") }, "walled");
    const { runId } = await requestRun(host, person, taskId, CLOCK_START);
    const batchId = obj((await okCall(person, "run_batch", { taskId, items: [1] })).batch, "b").id;
    const otherOwner = person.as({ owner: `${c.opts.owner}-other` });
    const otherWs = person.as({ workspace: `${workspace}-elsewhere` });
    for (const conn of [otherOwner, otherWs]) {
      const who = `${conn.ctx.workspace}/${conn.ctx.owner}`;
      expectPublicError(await conn.call("status", { taskId }), "task_not_found", who);
      expectPublicError(await conn.call("update", { taskId, body: "x" }), "task_not_found", who);
      expectPublicError(await conn.call("run", { taskId }), "task_not_found", who);
      expectPublicError(await conn.call("run_result", { runId }), "run_not_found", who);
      expectPublicError(await conn.call("cancel", { runId }), "run_not_found", who);
      expectPublicError(await conn.call("batch", { batchId }), "batch_not_found", who);
      const tasks = list((await okCall(conn, "list", { kind: "all" })).tasks, "tasks");
      assert(!tasks.some((t) => t.id === taskId), `${who} lists the task`);
      const runs = list((await okCall(conn, "runs", {})).runs, "runs");
      assert(!runs.some((r) => r.id === runId), `${who} lists the run`);
      const batches = list((await okCall(conn, "batches", {})).batches, "batches");
      assert(!batches.some((b) => b.id === batchId), `${who} lists the batch`);
    }
    await okCall(person, "status", { taskId });
  });
}

// ── Consent ──────────────────────────────────────────────────────────────

/** The subject a host would record consent for after `tool`'s successful call, per the document. */
function subjectOf(tool: string, args: Obj, out: Obj): string | null {
  const marking = CONTRACT.tools[tool]?.consent;
  assert(marking, `${tool} carries no consent marking`);
  return consentSubject(marking, args, out);
}

/**
 * Run consent is the host's own record (CONTRACT.md §9): the implementation answers the
 * subject at the marking's pointer, lists a saved definition's work at once, and answers its
 * runs with that subject as `taskId`, the saving caller as `ownerId`, and the tools as last
 * saved.
 */
async function consentCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "consent");
  const t = CLOCK_START;
  let scheduled = "";
  await h.run(
    "create answers the subject at the consent marking; begin_run answers it as taskId, its owner and the saved tools",
    async () => {
      const args = {
        manifest: {
          name: taskName(audit, "consent"),
          schedule: { intervalMs: HOUR },
          allowedTools: ["files__*"],
        },
        body: "scheduled",
      };
      const out = await okCall(person, "create", args);
      scheduled = str(obj(out.task, "task").id, "task.id");
      eq(subjectOf("create", args, out), scheduled, "the subject");
      const [occ] = (await host.dueAll(t, t + DAY)).occurrences;
      assert(occ, "a definition saved with its tools was not listed");
      const answer = await beginRun(host, occ, 1, t);
      eq(answer.taskId, scheduled, "taskId");
      eq(answer.ownerId, person.ctx.owner, "ownerId");
      eq(obj(answer.work, "work").allowedTools, ["files__*"], "work.allowedTools");
      await host.end(String(answer.runId), 1, outcome({ start: t, output: "ok" }));
    },
  );
  await h.run("an update that states no tools keeps the tools, and names no consent", async () => {
    const args = {
      taskId: scheduled,
      manifest: { name: taskName(audit, "renamed"), description: "renamed" },
    };
    const out = await okCall(person, "update", args);
    eq(subjectOf("update", args, out), null, "the subject");
    const later = t + DAY;
    const [occ] = (await host.dueAll(later, later + DAY)).occurrences;
    assert(occ, "no next occurrence after a rename");
    const answer = await beginRun(host, occ, 1, later);
    eq(obj(answer.work, "work").allowedTools, ["files__*"], "work.allowedTools");
    await host.end(String(answer.runId), 1, outcome({ start: later }));
  });
  await h.run(
    "an update that states its tools names the subject; its next run has them",
    async () => {
      const args = {
        taskId: scheduled,
        manifest: { description: "widened", allowedTools: ["files__*", "gmail__*"] },
      };
      const out = await okCall(person, "update", args);
      eq(subjectOf("update", args, out), scheduled, "the subject");
      const later = t + 2 * DAY;
      const [occ] = (await host.dueAll(later, later + DAY)).occurrences;
      assert(occ, "no next occurrence");
      const answer = await beginRun(host, occ, 1, later);
      eq(obj(answer.work, "work").allowedTools, ["files__*", "gmail__*"], "work.allowedTools");
      await host.end(String(answer.runId), 1, outcome({ start: later }));
      await okCall(person, "update", { taskId: scheduled, manifest: { schedule: null } });
    },
  );
  await consentRunCases(c, host, person);
  await h.run("delete drops the definition: its occurrence is skipped", async () => {
    const now = t + 10 * DAY;
    let doomed = "";
    const [occ] = await occurrencesOf(host, now, async () => {
      doomed = await createTask(
        person,
        { name: taskName(audit, "doomed"), schedule: { intervalMs: HOUR } },
        "x",
      );
    });
    assert(occ, "no occurrence");
    eq((await okCall(person, "delete", { taskId: doomed })).deleted, true, "deleted");
    const answer = await host.begin(occ.ref, 1, now);
    eq(answer.decision, "skip", "decision");
    expectPublicError(await person.call("status", { taskId: doomed }), "task_not_found", "status");
  });
}

async function consentRunCases(c: FullCtx, host: Host, person: Conn): Promise<void> {
  const { h, audit } = c;
  const t = CLOCK_START + 5 * DAY;
  const tools = ["gmail__*", "files__*"];
  await h.run("an inline run answers the one-off it saved as the subject", async () => {
    const args = { definition: inline("one off", { allowedTools: tools }) };
    let out: Obj = {};
    const [occ] = await occurrencesOf(host, t, async () => {
      out = await okCall(person, "run", args);
    });
    assert(occ, "no occurrence");
    const task = obj(out.task, "task");
    eq(task.id, out.taskId, "task.id");
    eq(subjectOf("run", args, out), out.taskId, "the subject");
    eq([...(task.allowedTools as string[])].sort(), [...tools].sort(), "tools");
    const answer = await beginRun(host, occ, 1, t);
    eq(answer.taskId, out.taskId, "taskId");
    eq(answer.ownerId, person.ctx.owner, "ownerId");
    await host.end(String(answer.runId), 1, outcome({ start: t }));
  });
  await h.run("a run by taskId answers no task, so it names no consent", async () => {
    const taskId = await createTask(person, { name: taskName(audit, "m") }, "m");
    const args = { taskId };
    const out = await okCall(person, "run", args);
    assert(!("task" in out), "a run by taskId answered a task");
    eq(subjectOf("run", args, out), null, "the subject");
    await okCall(person, "cancel", { runId: out.runId });
  });
  await h.run("an inline run_batch answers its one-off as the subject", async () => {
    const args = { definition: inline("each"), items: [1, 2], concurrency: 1 };
    let out: Obj = {};
    const made = await occurrencesOf(host, t + 2 * HOUR, async () => {
      out = await okCall(person, "run_batch", args);
    });
    assert(made.length === 1, `concurrency 1 listed ${made.length}`);
    const task = obj(out.task, "task");
    eq(task.allowedTools, ["*"], "the one-off's tools");
    eq(subjectOf("run_batch", args, out), task.id, "the subject");
    const answer = await beginRun(host, made[0] as Occurrence, 1, t + 2 * HOUR);
    eq(answer.taskId, task.id, "taskId");
    eq(answer.ownerId, person.ctx.owner, "ownerId");
    await host.end(String(answer.runId), 1, outcome({ start: t + 2 * HOUR }));
  });
}

// ── Definitions ──────────────────────────────────────────────────────────

async function definitionCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "definitions");
  const names = async () =>
    list((await okCall(person, "list", { kind: "all" })).tasks, "tasks").map((t) => t.name);
  await h.run('allowedTools is required; ["*"] is kept as every tool', async () => {
    const name = taskName(audit, "untooled");
    expectPublicError(
      await person.call("create", { manifest: { name }, body: "x" }),
      "invalid_input",
      "create without allowedTools",
    );
    expectPublicError(
      await person.call("run", { definition: { body: "x" } }),
      "invalid_input",
      "an inline run without allowedTools",
    );
    assert(!(await names()).includes(name), "a create without allowedTools saved a task");
    const taskId = await createTask(person, { name: taskName(audit, "every") }, "x");
    eq(obj((await okCall(person, "status", { taskId })).task, "task").allowedTools, ["*"], "kept");
    const { occ, runId } = await requestRun(host, person, taskId, CLOCK_START);
    eq(obj((await beginRun(host, occ, 1, CLOCK_START)).work, "work").allowedTools, ["*"], "work");
    await host.end(runId, 1, outcome({ start: CLOCK_START }));
  });
  await h.run("an id is minted, never the name; a name in use is task_exists", async () => {
    const name = taskName(audit, "unique");
    const taskId = await createTask(person, { name }, "x");
    assert(!taskId.includes("conformance"), `id ${taskId} is derived from the name`);
    const before = await names();
    expectPublicError(
      await person.call("create", { manifest: { name, allowedTools: ["*"] }, body: "y" }),
      "task_exists",
      "create with a name in use",
    );
    eq(await names(), before, "the tasks after a refused create");
  });
  await h.run("update renames a task and keeps its id; a taken name is task_exists", async () => {
    const taken = taskName(audit, "taken");
    await createTask(person, { name: taken }, "x");
    const taskId = await createTask(person, { name: taskName(audit, "renamed") }, "x");
    const renamed = taskName(audit, "new name");
    const out = await okCall(person, "update", { taskId, manifest: { name: renamed } });
    eq([obj(out.task, "task").id, obj(out.task, "task").name], [taskId, renamed], "renamed");
    expectPublicError(
      await person.call("update", { taskId, manifest: { name: taken } }),
      "task_exists",
      "a rename to a taken name",
    );
    eq(obj((await okCall(person, "status", { taskId })).task, "task").name, renamed, "the name");
  });
  await h.run("name, description and body are bounded; create takes no kind", async () => {
    const make = (manifest: Obj, body = "x") => ({
      manifest: { name: taskName(audit, "bounded"), allowedTools: ["*"], ...manifest },
      body,
    });
    for (const [what, args] of [
      ["a 201-character name", make({ name: "n".repeat(201) })],
      ["a 2001-character description", make({ description: "d".repeat(2001) })],
      ["a 65537-character body", make({}, "b".repeat(65537))],
      ["a kind", make({ kind: "oneoff" })],
    ] as const) {
      expectPublicError(await person.call("create", args), "invalid_input", what);
    }
  });
}

// ── Run labels ───────────────────────────────────────────────────────────

/**
 * A definition maps label keys to top-level input properties, checked when it is saved; each
 * run's work spec carries `task`, `batch` for a batch's run, and each mapped property its input
 * gives (CONTRACT.md §4, §7).
 */
async function labelCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "labels");
  const id = { type: "string", minLength: 1, maxLength: 64 };
  const inputSchema = {
    type: "object",
    properties: { leadId: id, campaignId: id, note: { type: "string" } },
    required: ["leadId"],
  };
  const labels = { lead: "leadId", campaign: "campaignId" };
  let taskId = "";
  await h.run("a definition's label mapping is checked when it is saved", async () => {
    const refused = (manifest: Obj) => ({
      manifest: {
        name: taskName(audit, "refused labels"),
        allowedTools: ["*"],
        inputSchema,
        ...manifest,
      },
      body: "x",
    });
    const seven = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`k${i}`, "leadId"]));
    for (const [what, manifest] of [
      ["a key the run labels' key rule refuses", { labels: { Lead: "leadId" } }],
      ["the automatic key task", { labels: { task: "leadId" } }],
      ["the automatic key batch", { labels: { batch: "leadId" } }],
      ["a property inputSchema does not have", { labels: { lead: "missing" } }],
      ["a property not bounded to a short non-empty string", { labels: { note: "note" } }],
      ["more keys than leave room for task and batch", { labels: seven }],
      ["no inputSchema", { labels, inputSchema: undefined }],
    ] as const) {
      const args = refused(manifest);
      if ((args.manifest as Obj).inputSchema === undefined)
        delete (args.manifest as Obj).inputSchema;
      expectPublicError(await person.call("create", args), "invalid_input", what);
    }
    taskId = await createTask(
      person,
      { name: taskName(audit, "labelled"), inputSchema, labels },
      "x",
    );
    expectPublicError(
      await person.call("update", { taskId, manifest: { inputSchema: null } }),
      "invalid_input",
      "an update leaving the mapping without its properties",
    );
  });
  await h.run(
    "a run's work carries task and each mapped property its input gives, never another",
    async () => {
      const t = CLOCK_START;
      const { occ, runId } = await requestRun(host, person, taskId, t, {
        input: { leadId: "lead-7", note: "not a label" },
      });
      const answer = await beginRun(host, occ, 1, t);
      eq(obj(answer.work, "work").labels, { task: taskId, lead: "lead-7" }, "work.labels");
      await host.end(runId, 1, outcome({ start: t }));
    },
  );
  await h.run("a batch's run carries batch too", async () => {
    const t = CLOCK_START + HOUR;
    let out: Obj = {};
    const made = await occurrencesOf(host, t, async () => {
      out = await okCall(person, "run_batch", {
        taskId,
        items: [{ leadId: "lead-1", campaignId: "spring" }],
        concurrency: 1,
      });
    });
    assert(made.length === 1, `the batch listed ${made.length} runs, want 1`);
    const batchId = str(obj(out.batch, "batch").id, "batch.id");
    const answer = await beginRun(host, made[0] as Occurrence, 1, t);
    eq(
      obj(answer.work, "work").labels,
      { task: taskId, batch: batchId, lead: "lead-1", campaign: "spring" },
      "work.labels",
    );
    await host.end(String(answer.runId), 1, outcome({ start: t }));
  });
}

// ── Delivery ─────────────────────────────────────────────────────────────

async function deliveryCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "delivery");
  const name = taskName(audit, "delivered");
  const target = {
    tool: "mail__send_to_me",
    input: { subject: "{{task}}: {{headline}}", body: "{{output}}", link: "{{ link }}" },
  };
  let taskId = "";
  await h.run(
    "a save refuses a delivery target allowedTools do not reach, or an unknown placeholder",
    async () => {
      for (const [what, deliver, allowedTools] of [
        ["a tool outside allowedTools", [target], ["files__*"]],
        ["a glob", [{ tool: "mail__*" }], ["mail__*"]],
        ["an unknown placeholder", [{ tool: target.tool, input: { s: "{{title}}" } }], ["mail__*"]],
      ] as const) {
        expectPublicError(
          await person.call("create", {
            manifest: { name: taskName(audit, "refused delivery"), allowedTools, deliver },
            body: "x",
          }),
          "invalid_input",
          what,
        );
      }
    },
  );
  await h.run(
    "begin_run answers deliver with {{task}} filled in, and a later claim hands an unrecorded delivery over",
    async () => {
      taskId = await createTask(
        person,
        { name, allowedTools: ["mail__*"], deliver: [target] },
        "x",
      );
      const { occ, runId } = await requestRun(host, person, taskId, CLOCK_START);
      const begun = await beginRun(host, occ, 1, CLOCK_START);
      const work = obj(begun.work, "work");
      eq(
        work.deliver,
        [{ tool: target.tool, input: { ...target.input, subject: `${name}: {{headline}}` } }],
        "work.deliver",
      );
      expectCode(
        await host.conn.call("record_delivery", {
          runId,
          index: 0,
          tool: target.tool,
          status: "delivered",
          attempts: 1,
        }),
        "invalid_input",
        "record_delivery before end_run",
      );
      await host.end(runId, 1, outcome({ start: CLOCK_START, output: "done" }));
      const later = await host.begin(occ.ref, 2, CLOCK_START);
      eq(
        later.completed,
        { runId, taskId: begun.taskId, ownerId: begun.ownerId, work, output: "done" },
        "a later claim's completed, before any delivery is recorded",
      );
      const failed = {
        runId,
        index: 0,
        tool: target.tool,
        status: "failed",
        attempts: 3,
        error: "timeout",
      };
      const first = await okCall(host.conn, "record_delivery", failed);
      assert(list(first.notices, "notices").length === 1, "a failed delivery raised no notice");
      const repeat = await okCall(host.conn, "record_delivery", { ...failed, status: "delivered" });
      eq(repeat.notices, first.notices, "a repeat's notices");
      const recorded = await host.begin(occ.ref, 3, CLOCK_START);
      assert(
        !("completed" in recorded),
        "a skip carried completed after every target was recorded",
      );
      expectCode(
        await host.conn.call("record_delivery", { ...failed, index: 1 }),
        "invalid_input",
        "record_delivery for a target the work did not deliver",
      );
      expectCode(
        await host.conn.call("record_delivery", { ...failed, runId: "run_absent" }),
        "run_not_found",
        "record_delivery for an unknown run",
      );
      const result = obj((await runResult(person, runId)).result, "result");
      eq(
        result.deliveries,
        [{ tool: target.tool, status: "failed", attempts: 3, error: "timeout" }],
        "result.deliveries",
      );
    },
  );
}

// ── The clock rule and due ───────────────────────────────────────────────

/**
 * A write records the call's `now` (CONTRACT.md §6): a definition's `createdAt` and
 * `updatedAt`, and a run's `requestedAt`, which `upcoming` shows as `queuedAt`. Those fields
 * are optional in the public outputs, so each is judged where the implementation gives it.
 */
async function recordsCase(h: Harness, audit: Audit, person: Conn): Promise<void> {
  await h.run("a write records the call's now: createdAt, updatedAt, requestedAt", async () => {
    const created = CLOCK_START + 7 * MINUTE;
    const asked = CLOCK_START + 9 * MINUTE;
    const out = await okCall(person.as({ now: created }), "create", {
      manifest: { name: taskName(audit, "stamped"), allowedTools: ["*"] },
      body: "s",
    });
    const task = obj(out.task, "task");
    const taskId = str(task.id, "task.id");
    for (const field of ["createdAt", "updatedAt"]) {
      if (task[field] !== undefined) eq(task[field], at(created), `task.${field}`);
    }
    const { runId } = await okCall(person.as({ now: asked }), "run", { taskId });
    const queued = list((await okCall(person.as({ now: asked }), "upcoming", {})).queued, "queued");
    const row = queued.find((q) => q.runId === runId);
    if (row?.queuedAt !== undefined) eq(row.queuedAt, at(asked), "queued[].queuedAt");
    await okCall(person, "cancel", { runId });
    await okCall(person, "delete", { taskId });
  });
}

async function clockCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "clock");
  const t = CLOCK_START;
  const nine = Date.UTC(2031, 2, 1, 9, 0, 0);
  const once = t + 2 * HOUR;
  let cronKey = "";
  let cronTask = "";
  let cronRef = "";
  await h.run(
    "a schedule's first occurrence comes from due's now, never the wall clock",
    async () => {
      await createTask(
        person,
        { name: taskName(audit, "interval"), schedule: { intervalMs: DAY } },
        "i",
      );
      cronTask = await createTask(
        person,
        { name: taskName(audit, "cron"), schedule: { cron: "0 9 * * *", timezone: "UTC" } },
        "c",
      );
      await createTask(person, { name: taskName(audit, "once"), schedule: { at: at(once) } }, "o");
      const { occurrences } = await host.dueAll(t, t + DAY);
      const times = occurrences.map((o) => o.notBefore ?? "at once");
      assert(occurrences.length === 3, `listed ${JSON.stringify(times)}`);
      const cron = occurrences.find((o) => o.notBefore === at(nine));
      assert(cron, `no cron occurrence at ${at(nine)}: ${JSON.stringify(times)}`);
      assert(
        times.includes(at(once)),
        `no once occurrence at ${at(once)}: ${JSON.stringify(times)}`,
      );
      const interval = times.filter((x) => x !== at(nine) && x !== at(once));
      assert(
        interval.length === 1 && ["at once", at(t), at(t + DAY)].includes(interval[0] as string),
        `the interval's first occurrence ${JSON.stringify(interval)} is not anchored on due's now`,
      );
      cronKey = cron.key;
      cronRef = cron.ref;
    },
  );
  await h.run("an occurrence due after until is not listed", async () => {
    const { occurrences } = await host.dueAll(t, t + HOUR);
    const late = occurrences.filter((o) => o.notBefore && Date.parse(o.notBefore) > t + HOUR);
    eq(late, [], "occurrences after until");
    assert(!occurrences.some((o) => o.key === cronKey), "the 09:00 occurrence is listed before it");
  });
  await h.run(
    "an occurrence whose time changes has a new key, and the old one is skipped",
    async () => {
      await okCall(person, "update", {
        taskId: cronTask,
        manifest: { schedule: { cron: "0 10 * * *", timezone: "UTC" } },
      });
      const { occurrences } = await host.dueAll(t, t + DAY);
      const ten = occurrences.find((o) => o.notBefore === at(nine + HOUR));
      assert(ten, "no occurrence at 10:00");
      assert(ten.key !== cronKey, "the key did not change with the time");
      assert(!occurrences.some((o) => o.key === cronKey), "the 09:00 occurrence is still listed");
      eq((await host.begin(cronRef, 1, nine)).decision, "skip", "the old occurrence's claim");
    },
  );
  await h.run("a disabled definition's occurrence is skipped when claimed", async () => {
    const { occurrences } = await host.dueAll(t, t + DAY);
    const ten = occurrences.find((o) => o.notBefore === at(nine + HOUR));
    assert(ten, "no occurrence at 10:00");
    await okCall(person, "update", { taskId: cronTask, manifest: { enabled: false } });
    eq((await host.begin(ten.ref, 1, nine + HOUR)).decision, "skip", "decision");
    const after = (await host.dueAll(t, t + DAY)).occurrences;
    assert(!after.some((o) => o.key === ten.key), "a disabled task's occurrence is listed");
  });
  await recordsCase(h, audit, person);
}

/**
 * A once's lateness is judged where `due` produces it (CONTRACT.md §5.1, §5.2, §6): one first
 * listed far past its time was missed while the host was down; one listed in time is owed to
 * the host's queue and runs however late it is claimed. "Far" is 30 days: past any grace an
 * implementation could choose.
 */
async function onceCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "once");
  const t = CLOCK_START;
  const LATE = 30 * DAY;
  await h.run("a once listed by due runs however long the host's queue held it", async () => {
    const taskId = await createTask(
      person,
      { name: taskName(audit, "queued-once"), schedule: { at: at(t + HOUR) } },
      "q",
    );
    const listed = (await host.dueAll(t, t + DAY)).occurrences.filter(
      (o) => o.notBefore === at(t + HOUR),
    );
    assert(listed.length === 1, `the once is listed ${listed.length} times, want 1`);
    const occ = listed[0] as Occurrence;
    // The host stays up, and due keeps listing the produced occurrence as it waits.
    const later = (await host.dueAll(t + HOUR + LATE, t + HOUR + LATE)).occurrences;
    assert(
      later.some((o) => o.key === occ.key),
      "a once produced in time was judged missed by a later due",
    );
    const answer = await beginRun(host, occ, 1, t + HOUR + LATE);
    await host.end(str(answer.runId, "runId"), 1, outcome({ start: t + HOUR + LATE }));
    eq(await execution(person, str(answer.runId, "runId")), "completed", "execution");
    const task = obj((await okCall(person, "status", { taskId })).task, "task");
    eq(obj(task.onceDone, "onceDone").outcome, "ran", "onceDone.outcome");
  });
  await h.run(
    "a once first seen by due far past its time was missed: recorded skipped, never listed",
    async () => {
      // Saved ahead of the host's latest now (the last case's), then first seen far past it.
      const when = t + 2 * HOUR + LATE;
      const taskId = await createTask(
        person,
        { name: taskName(audit, "missed-once"), schedule: { at: at(when) } },
        "m",
      );
      const now = when + LATE;
      const listed = (await host.dueAll(now, now + DAY)).occurrences;
      assert(!listed.some((o) => o.notBefore === at(when)), "the missed once is listed");
      const status = await okCall(person, "status", { taskId });
      eq(obj(obj(status.task, "task").onceDone, "onceDone").outcome, "missed", "onceDone");
      const runs = list(status.recentRuns, "recentRuns");
      eq(
        runs.map((r) => obj(r, "run").execution),
        ["skipped"],
        "the missed occurrence's record",
      );
    },
  );
  await h.run(
    "a once at or before the call's now is invalid_input at create and update, with no due",
    async () => {
      // A workspace no due has reached: the call's own now is what has passed.
      const now = t + DAY;
      const fresh = scenario(c, "once-ahead").person.as({ now });
      const once = (label: string, when: number) => ({
        manifest: { name: taskName(audit, label), schedule: { at: at(when) }, allowedTools: ["*"] },
        body: "p",
      });
      expectPublicError(
        await fresh.call("create", once("past-once", now - HOUR)),
        "invalid_input",
        "create",
      );
      expectPublicError(
        await fresh.call("create", once("now-once", now)),
        "invalid_input",
        "create at the call's now",
      );
      const ahead = once("moved-once", now + HOUR);
      const taskId = await createTask(fresh, ahead.manifest, ahead.body);
      const moved = await fresh.call("update", {
        taskId,
        manifest: { schedule: { at: at(now - MINUTE) } },
      });
      expectPublicError(moved, "invalid_input", "update");
    },
  );
}

async function pagingCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "paging");
  const t = CLOCK_START;
  await h.run("due pages by limit and cursor, repeating until, no repeats or skips", async () => {
    // One run per task: a task with a run queued refuses another (§4).
    for (let i = 0; i < 5; i++) {
      const taskId = await createTask(person, { name: taskName(audit, `paging ${i}`) }, "p");
      await okCall(person, "run", { taskId });
    }
    const keys: string[] = [];
    let cursor: unknown;
    let pages = 0;
    do {
      const page = await host.due(t, t + DAY, {
        limit: 2,
        ...(typeof cursor === "string" ? { cursor } : {}),
      });
      const occ = list(page.occurrences, "occurrences");
      assert(occ.length <= 2, `a page of ${occ.length} over limit 2`);
      keys.push(...occ.map((o) => String(o.key)));
      cursor = page.nextCursor;
      pages++;
    } while (typeof cursor === "string" && pages < 50);
    eq(cursor, null, "the last page's nextCursor");
    eq(keys.length, new Set(keys).size, "an occurrence was listed twice");
    eq(keys.length, 5, "occurrences listed");
    assert(pages >= 3, `${pages} pages for 5 occurrences at limit 2`);
  });
  await h.run(
    "a later due page sent at a later now is judged at the first page's instant",
    async () => {
      // Five runs are queued (the last case's), so a page of one leaves a cursor; the once
      // waits behind them, in its grace at the first page's now and far past it at the later.
      const soon = t + MINUTE;
      await createTask(
        person,
        { name: taskName(audit, "paged-once"), schedule: { at: at(soon) } },
        "o",
      );
      // An until past both instants, so an anchor on either would be listed.
      const until = t + 60 * DAY;
      const first = await host.due(t, until, { limit: 1 });
      const cursor = first.nextCursor;
      assert(typeof cursor === "string", "a page of one over six occurrences left no cursor");
      const later = t + 30 * DAY;
      // Saved between the pages: if a later page lists it, its anchor is the listing's instant.
      await createTask(
        person.as({ now: later }),
        { name: taskName(audit, "paged-interval"), schedule: { intervalMs: DAY } },
        "i",
      );
      const rest: Occurrence[] = [];
      let next: unknown = cursor;
      for (let pages = 0; typeof next === "string" && pages < 50; pages++) {
        const page = await okCall(
          host.conn,
          "due",
          { until: at(until), limit: 1, cursor: next },
          { now: later },
        );
        rest.push(...list(page.occurrences, "occurrences").map(toOccurrence));
        next = page.nextCursor;
      }
      assert(
        rest.some((o) => o.notBefore === at(soon)),
        "the once in its grace at the first page's now was judged at the later page's",
      );
      const anchoredLater = rest.filter(
        (o) => o.notBefore !== undefined && Date.parse(o.notBefore) >= later,
      );
      eq(anchoredLater, [], "occurrences anchored on the later page's now");
    },
  );
  await h.run("every page of a listing carries the whole cancel list", async () => {
    const taskId = await createTask(person, { name: taskName(audit, "pcancel") }, "p");
    const { runId, occ } = await requestRun(host, person, taskId, t);
    await beginRun(host, occ, 1, t);
    eq((await okCall(person, "cancel", { runId })).cancelled, true, "cancelled");
    let cursor: unknown;
    let pages = 0;
    do {
      const page = await host.due(t, t + DAY, {
        limit: 1,
        ...(typeof cursor === "string" ? { cursor } : {}),
      });
      eq(page.cancel, [runId], `page ${pages + 1}'s cancel`);
      cursor = page.nextCursor;
      pages++;
    } while (typeof cursor === "string" && pages < 50);
    assert(pages >= 2, "the listing had one page");
    await host.end(runId, 1, outcome({ start: t, stop: "cancelled" }));
    eq((await host.due(t, t + DAY)).cancel, [], "cancel after end_run");
  });
}

// ── Fencing ──────────────────────────────────────────────────────────────

async function fencingCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "fencing");
  const t = CLOCK_START;
  let ref = "";
  let first: Obj = {};
  let runId = "";
  await h.run("begin_run is idempotent per (ref, token)", async () => {
    const taskId = await createTask(person, { name: taskName(audit, "fence") }, "fenced");
    const { occ } = await requestRun(host, person, taskId, t);
    ref = occ.ref;
    first = await beginRun(host, occ, 3, t);
    runId = String(first.runId);
    eq(await host.begin(ref, 3, t + 5000), first, "the repeated answer");
  });
  await h.run("a lower token is token_stale and writes nothing", async () => {
    const r = await host.conn.call("begin_run", { ref, token: 2 });
    expectCode(r, "token_stale", "begin_run");
    eq(await host.begin(ref, 3, t), first, "the token 3 answer after the stale call");
  });
  await h.run(
    "at most once: a higher token is answered skip with the earlier run interrupted",
    async () => {
      const skip = await host.begin(ref, 4, t + MINUTE);
      eq(skip.decision, "skip", "decision");
      eq(skip.interrupted, { runId, token: 3 }, "interrupted");
      eq(await host.begin(ref, 4, t + MINUTE), skip, "the repeated token 4 answer");
      // Every higher claim names the run until its end_run lands, so a second takeover
      // never strands it.
      const third = await host.begin(ref, 5, t + 2 * MINUTE);
      eq(third.decision, "skip", "a third claim's decision");
      eq(third.interrupted, { runId, token: 3 }, "a third claim's interrupted");
    },
  );
  await h.run("end_run names only a run begin_run answered", async () => {
    const end = {
      runId: "run_never_answered",
      token: 1,
      outcome: outcome({ start: t }),
    };
    expectCode(await host.conn.call("end_run", end), "run_not_found", "an unknown run");
    const taskId = await createTask(person, { name: taskName(audit, "queued") }, "q");
    const queued = str((await okCall(person, "run", { taskId })).runId, "runId");
    expectCode(
      await host.conn.call("end_run", { ...end, runId: queued }),
      "run_not_found",
      "a queued run",
    );
  });
  await h.run("end_run with another token is token_stale", async () => {
    const end = { runId, outcome: outcome({ start: t }) };
    expectCode(await host.conn.call("end_run", { ...end, token: 99 }), "token_stale", "token 99");
    expectCode(
      await host.conn.call("end_run", { ...end, token: 4 }),
      "token_stale",
      "the skip's token",
    );
  });
  let notices: unknown;
  let recorded: unknown;
  await h.run(
    "end_run from the interrupted run's token replaces the provisional record",
    async () => {
      // The host closing it never saw it start: its outcome's start is the close's.
      const o = outcome({
        start: t + 3 * MINUTE,
        stop: "error",
        error: { code: "interrupted", transient: true },
      });
      const ended = await host.end(runId, 3, o);
      notices = ended.notices;
      eq(await execution(person, runId), "failed", "the run");
      // The answer states the run as recorded: a read's own words, and how the outcome that
      // stands stopped. A person's `run` asked for this one, so its trigger is manual.
      const read = obj((await runResult(person, runId)).run, "run");
      const rec = obj(ended.recorded, "recorded");
      eq(
        [rec.taskId, rec.trigger, rec.execution, rec.degraded ?? false, rec.stopReason, rec.error],
        [read.taskId, "manual", "failed", false, "error", { code: "interrupted", transient: true }],
        "what the end recorded",
      );
      if (read.trigger !== undefined) eq(rec.trigger, read.trigger, "the read's trigger");
      recorded = ended.recorded;
      // The host's report closed it: a later claim names no interrupted run, and the run is
      // in no listing's cancel.
      const after = await host.begin(ref, 6, t + 3 * MINUTE);
      eq([after.decision, after.interrupted], ["skip", undefined], "a claim after its end_run");
      assert(!(await host.dueAll(t, t + DAY)).cancel.includes(runId), "the ended run in cancel");
      const ran = obj((await runResult(person, runId)).run, "run");
      assert(typeof ran.completedAt === "string", "the ended run has no completedAt");
      eq(ran.startedAt, at(t), "the start, its begin_run's now");
    },
  );
  await h.run(
    "end_run is first-wins: a repeat answers the first's notices and changes nothing",
    async () => {
      const again = await host.end(runId, 3, outcome({ start: t, output: "late success" }));
      eq(again.notices, notices, "notices");
      eq(again.recorded, recorded, "recorded on a repeat that carried another outcome");
      eq(await execution(person, runId), "failed", "the run");
    },
  );
  await outcomeValidationCase(c, host, person);
}

async function outcomeValidationCase(c: FullCtx, host: Host, person: Conn): Promise<void> {
  const t = CLOCK_START + HOUR;
  await c.h.run("an outcome breaking its schema's pairings is invalid_input", async () => {
    const taskId = await createTask(person, { name: taskName(c.audit, "pairs") }, "pairs");
    const { occ } = await requestRun(host, person, taskId, t);
    const runId = String((await beginRun(host, occ, 1, t)).runId);
    const bad = [
      outcome({ start: t, error: { code: "internal", transient: false } }),
      outcome({ start: t, stop: "not_started" }),
      outcome({ start: t, stop: "error" }),
      outcome({ start: t, extra: { spendStop: "exhausted" } }),
      outcome({ start: t, stop: "timeout", extra: { wrapUpLimit: "max_iterations" } }),
      { ...outcome({ start: t }), surprise: 1 },
      outcome({ start: t, extra: { toolUsage: Array.from({ length: 65 }, () => TOOL_USAGE_ROW) } }),
      outcome({ start: t, extra: { toolUsage: [{ ...TOOL_USAGE_ROW, quantity: "1e3" }] } }),
      outcome({ start: t, extra: { toolUsage: [{ ...TOOL_USAGE_ROW, unit: "credit" }] } }),
    ];
    for (const o of bad) {
      const r = await host.conn.call("end_run", { runId, token: 1, outcome: o });
      expectCode(r, "invalid_input", `outcome ${JSON.stringify(o).slice(0, 120)}`);
    }
    eq(await execution(person, runId), "running", "the run");
    await host.end(runId, 1, outcome({ start: t, output: "fine" }));
  });
}

// ── The run flow ─────────────────────────────────────────────────────────

async function runFlowCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "run");
  const t = CLOCK_START;
  const prompt = `Do the thing ${marker(audit, "prompt")}`;
  const input = { ask: marker(audit, "input") };
  let taskId = "";
  let runId = "";
  let occ: Occurrence = { key: "", ref: "" };
  await h.run("run answers runId and taskId at once, and the run reads queued", async () => {
    taskId = await createTask(person, { name: taskName(audit, "flow") }, prompt);
    let out: Obj = {};
    const made = await occurrencesOf(host, t, async () => {
      out = await okCall(person, "run", { taskId, input });
    });
    runId = str(out.runId, "runId");
    eq(out.taskId, taskId, "taskId");
    eq(await execution(person, runId), "queued", "the run");
    const up = await okCall(person, "upcoming", {});
    assert(
      list(up.queued, "queued").some((q) => q.taskId === taskId),
      "upcoming does not list it queued",
    );
    assert(made.length === 1, `run listed ${made.length} occurrences`);
    occ = made[0] as Occurrence;
  });
  await h.run("due lists a requested run due at once", async () => {
    assert(occ.key, "no occurrence");
    assert(occ.notBefore === undefined, `notBefore ${occ.notBefore}`);
  });
  await h.run("begin_run answers the run with its work spec", async () => {
    const answer = await beginRun(host, occ, 1, t);
    eq(answer.runId, runId, "runId");
    const work = obj(answer.work, "work");
    eq([work.kind, work.prompt, work.input], ["agent", prompt, input], "work");
    if (work.trigger !== undefined) eq(work.trigger, "manual", "trigger");
    eq(await execution(person, runId), "running", "the run");
    const up = await okCall(person, "upcoming", {});
    assert(
      list(up.running, "running").some((r) => r.runId === runId),
      "upcoming does not list it running",
    );
  });
  await h.run("a complete run reads completed, with its result", async () => {
    const output = `Here it is ${marker(audit, "output")}`;
    await host.end(runId, 1, outcome({ start: t, end: t + 2000, output }));
    const read = await runResult(person, runId);
    eq(obj(read.run, "run").execution, "completed", "execution");
    const result = obj(read.result, "result");
    eq(result.output, output, "output");
    assert(typeof result.completedAt === "string", "no completedAt");
  });
  await runOutcomeCases(c, host, person, taskId);
  await runPagingCase(c, person, taskId, runId);
  await idempotencyCases(c, host, person, taskId);
  await activeRunCase(c, host, person, taskId);
  await h.run("status and list show the task", async () => {
    const status = await okCall(person, "status", { taskId });
    eq(obj(status.task, "task").body, prompt, "body");
    assert(list(status.recentRuns, "recentRuns").length > 0, "no recent runs");
    const tasks = list((await okCall(person, "list", {})).tasks, "tasks");
    assert(
      tasks.some((x) => x.id === taskId),
      "not listed",
    );
  });
}

async function runOutcomeCases(
  c: FullCtx,
  host: Host,
  person: Conn,
  taskId: string,
): Promise<void> {
  const { h, audit } = c;
  const t = CLOCK_START + HOUR;
  await h.run("an error outcome reads failed, and its notices carry no task content", async () => {
    const { runId, occ } = await requestRun(host, person, taskId, t);
    await beginRun(host, occ, 1, t);
    const error = {
      code: "model_error",
      transient: false,
      message: `boom ${marker(audit, "error")}`,
    };
    await host.end(runId, 1, outcome({ start: t, stop: "error", error }));
    eq(await execution(person, runId), "failed", "the run");
  });
  await h.run("a not_started exclusive_busy outcome reads skipped", async () => {
    const { runId, occ } = await requestRun(host, person, taskId, t + MINUTE);
    await beginRun(host, occ, 1, t + MINUTE);
    const error = { code: "exclusive_busy", transient: true };
    await host.end(
      runId,
      1,
      outcome({ start: t + MINUTE, stop: "not_started", error, inputTokens: 0, outputTokens: 0 }),
    );
    eq(await execution(person, runId), "skipped", "execution");
  });
  await h.run("a not_started refusal for spend may name the account that refused it", async () => {
    const { runId, occ } = await requestRun(host, person, taskId, t + 2 * MINUTE);
    await beginRun(host, occ, 1, t + 2 * MINUTE);
    const error = { code: "spend_limit", transient: false };
    const spend = { spendAccountId: "conformance-account", spendStop: "exhausted" };
    await host.end(
      runId,
      1,
      outcome({
        start: t + 2 * MINUTE,
        stop: "not_started",
        error,
        inputTokens: 0,
        outputTokens: 0,
        extra: spend,
      }),
    );
    assert((await execution(person, runId)) !== "running", "the run did not end");
  });
  await h.run("an outcome's tool usage reads back on the run in run_result and runs", async () => {
    const start = t + 3 * MINUTE;
    const { runId, occ } = await requestRun(host, person, taskId, start);
    await beginRun(host, occ, 1, start);
    const { cost: _, ...unpriced } = TOOL_USAGE_ROW;
    const rows = [
      TOOL_USAGE_ROW,
      { ...unpriced, meter: "page.render", unit: "page", unpricedEntries: 3 },
    ];
    await host.end(
      runId,
      1,
      outcome({ start, output: "used", cost: 0.02, extra: { toolUsage: rows } }),
    );
    const read = obj((await runResult(person, runId)).run, "run");
    eq(read.toolUsage, rows, "run_result's run.toolUsage");
    eq(read.costUsd, 0.02, "run_result's run.costUsd");
    const listed = list((await okCall(person, "runs", { taskId, limit: 10 })).runs, "runs");
    eq(listed.find((r) => r.id === runId)?.toolUsage, rows, "runs' toolUsage");
  });
}

async function runPagingCase(
  c: FullCtx,
  person: Conn,
  taskId: string,
  firstRun: string,
): Promise<void> {
  await c.h.run(
    "runs lists ended runs newest first and pages by cursor without repeats",
    async () => {
      const seen: Obj[] = [];
      let cursor: unknown;
      for (let i = 0; i < 100; i++) {
        const page = await okCall(person, "runs", {
          taskId,
          limit: 1,
          ...(typeof cursor === "string" ? { cursor } : {}),
        });
        const runs = list(page.runs, "runs");
        assert(runs.length <= 1, "a page over its limit");
        seen.push(...runs);
        cursor = page.nextCursor;
        if (typeof cursor !== "string") break;
      }
      const ids = seen.map((r) => String(r.id));
      eq(ids.length, new Set(ids).size, "a run was listed twice");
      assert(ids.length >= 3 && ids.includes(firstRun), `runs listed ${JSON.stringify(ids)}`);
      const starts = seen.map((r) => Date.parse(String(r.startedAt)));
      for (let i = 1; i < starts.length; i++) {
        assert((starts[i] as number) <= (starts[i - 1] as number), "not newest first");
      }
    },
  );
}

async function idempotencyCases(
  c: FullCtx,
  host: Host,
  person: Conn,
  taskId: string,
): Promise<void> {
  const { h } = c;
  await h.run("a repeated idempotencyKey answers the first run, existing", async () => {
    const key = `key-${serial++}`;
    const first = await okCall(person, "run", { taskId, idempotencyKey: key });
    const again = await okCall(person, "run", { taskId, idempotencyKey: key });
    eq(again.runId, first.runId, "runId");
    eq(again.existing, true, "existing");
    await okCall(person, "cancel", { runId: first.runId });
    await host.dueAll(CLOCK_START, CLOCK_START + DAY);
  });
  await h.run("an idempotencyKey repeated with another inline definition is conflict", async () => {
    const key = `inline-${serial++}`;
    const first = await okCall(person, "run", {
      definition: inline("first body"),
      idempotencyKey: key,
    });
    const same = await okCall(person, "run", {
      definition: inline("first body"),
      idempotencyKey: key,
    });
    eq(same.runId, first.runId, "the same definition's runId");
    const other = await person.call("run", {
      definition: inline("other body"),
      idempotencyKey: key,
    });
    expectPublicError(other, "conflict", "run");
    await okCall(person, "cancel", { runId: first.runId });
  });
  await h.run(
    "two owners' inline runs under the same idempotencyKey are different one-offs",
    async () => {
      // A keyed one-off's id is derived from its owner as well as its key (§4).
      const key = `shared-${serial++}`;
      const other = person.as({ owner: `${c.opts.owner}-other` });
      const mine = await okCall(person, "run", { definition: inline("mine"), idempotencyKey: key });
      const theirs = await okCall(other, "run", {
        definition: inline("theirs"),
        idempotencyKey: key,
      });
      const ids = [mine, theirs].map((out) => str(obj(out.task, "task").id, "task.id"));
      assert(ids[0] !== ids[1], `both owners' one-offs have the id ${ids[0]}`);
      eq([mine.taskId, theirs.taskId], ids, "taskId is the one-off's id");
      await okCall(person, "cancel", { runId: mine.runId });
      await okCall(other, "cancel", { runId: theirs.runId });
    },
  );
  await h.run(
    "two owners' first create and keyed run_batch in a fresh workspace mint different ids",
    async () => {
      // §4: ids are minted so two owners' tasks do not share one, whichever tool mints it.
      const owners = ["first", "second"].map(
        (who) => scenario(c, "owner-ids", `${c.opts.owner}-${who}`).person,
      );
      const key = `batch-${serial++}`;
      const ids: string[] = [];
      for (const [i, owner] of owners.entries()) {
        ids.push(await createTask(owner, { name: taskName(c.audit, `owner-ids-${i}`) }, "saved"));
        const out = await okCall(owner, "run_batch", {
          definition: inline(`each ${i}`),
          items: [1],
          idempotencyKey: key,
        });
        ids.push(str(obj(out.task, "task").id, "task.id"));
        const batchId = String(obj(out.batch, "batch").id);
        await okCall(owner, "batch_control", { batchId, action: "cancel" });
      }
      eq(new Set(ids).size, ids.length, `ids ${JSON.stringify(ids)} are not all different`);
    },
  );
}

async function activeRunCase(c: FullCtx, host: Host, person: Conn, taskId: string): Promise<void> {
  const t = CLOCK_START + 2 * HOUR;
  await c.h.run(
    "run of a task with a run queued or running is conflict, asking for nothing",
    async () => {
      const { runId, occ } = await requestRun(host, person, taskId, t);
      const made = await occurrencesOf(host, t, async () =>
        expectPublicError(await person.call("run", { taskId }), "conflict", "run while queued"),
      );
      eq(made, [], "occurrences a refused run made");
      await beginRun(host, occ, 1, t);
      expectPublicError(await person.call("run", { taskId }), "conflict", "run while running");
      await host.end(runId, 1, outcome({ start: t }));
      const next = str((await okCall(person, "run", { taskId })).runId, "runId");
      await okCall(person, "cancel", { runId: next });
    },
  );
}

// ── Cancel ───────────────────────────────────────────────────────────────

async function cancelCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "cancel");
  const t = CLOCK_START;
  let taskId = "";
  await h.run(
    "a queued run cancelled before begin ends cancelled, and its claim is skipped",
    async () => {
      taskId = await createTask(person, { name: taskName(audit, "cancel") }, "c");
      const { runId, occ } = await requestRun(host, person, taskId, t);
      const out = await okCall(person, "cancel", { runId });
      eq([out.cancelled, out.runId], [true, runId], "cancel");
      eq(await execution(person, runId), "cancelled", "execution");
      eq((await host.begin(occ.ref, 1, t)).decision, "skip", "the claim");
      eq((await host.due(t, t + DAY)).cancel, [], "cancel of a run never begun");
    },
  );
  await h.run(
    "a begun run cancelled is in due's cancel on every due until its end_run",
    async () => {
      const { runId, occ } = await requestRun(host, person, taskId, t + MINUTE);
      await beginRun(host, occ, 1, t + MINUTE);
      eq((await okCall(person, "cancel", { runId })).cancelled, true, "cancelled");
      for (let i = 0; i < 3; i++)
        eq((await host.due(t + MINUTE * (2 + i), t + DAY)).cancel, [runId], `due ${i + 1}`);
      await host.end(runId, 1, outcome({ start: t + MINUTE, stop: "cancelled" }));
      eq((await host.due(t + 10 * MINUTE, t + DAY)).cancel, [], "after end_run");
      eq(await execution(person, runId), "cancelled", "execution");
      eq((await okCall(person, "cancel", { runId })).cancelled, false, "cancelling an ended run");
    },
  );
}

// ── Assessment ───────────────────────────────────────────────────────────

async function assessmentCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "assess");
  const t = CLOCK_START;
  const outputSchema = {
    type: "object",
    required: ["answer"],
    properties: { answer: { type: "string" } },
  };
  let taskId = "";
  await h.run("a deliverable matching the output schema is verdict pass", async () => {
    taskId = await createTask(person, { name: taskName(audit, "assess"), outputSchema }, "answer");
    const { runId, occ } = await requestRun(host, person, taskId, t);
    const answer = await beginRun(host, occ, 1, t);
    eq(obj(answer.work, "work").outputSchema, outputSchema, "work.outputSchema");
    await host.end(runId, 1, outcome({ start: t, output: JSON.stringify({ answer: "yes" }) }));
    const run = obj((await runResult(person, runId)).run, "run");
    eq(obj(run.assessment, "assessment").verdict, "pass", "verdict");
  });
  await h.run(
    "a deliverable failing its output schema is verdict fail and raises a notice",
    async () => {
      const { runId, occ } = await requestRun(host, person, taskId, t + MINUTE);
      await beginRun(host, occ, 1, t + MINUTE);
      const output = `not json ${marker(audit, "output")}`;
      const out = await host.end(runId, 1, outcome({ start: t + MINUTE, output }));
      assert(list(out.notices, "notices").length > 0, "no notice");
      const run = obj((await runResult(person, runId)).run, "run");
      eq(obj(run.assessment, "assessment").verdict, "fail", "verdict");
    },
  );
  await h.run("a deliverable with no output schema is not assessed", async () => {
    const plain = await createTask(person, { name: taskName(audit, "plain") }, "p");
    const { runId, occ } = await requestRun(host, person, plain, t + HOUR);
    await beginRun(host, occ, 1, t + HOUR);
    await host.end(runId, 1, outcome({ start: t + HOUR, output: "anything" }));
    const run = obj((await runResult(person, runId)).run, "run");
    if (run.assessment !== undefined)
      eq(obj(run.assessment, "a").verdict, "not_assessed", "verdict");
  });
  await h.run("a token budget is a spend account its runs' usage lowers", async () => {
    const budgeted = await createTask(
      person,
      { name: taskName(audit, "budget"), tokenBudget: { maxInputTokens: 1000 } },
      "b",
    );
    const accounts = async (now: number) => {
      const { runId, occ } = await requestRun(host, person, budgeted, now);
      const work = obj((await beginRun(host, occ, 1, now)).work, "work");
      const account = list(work.spendAccounts, "spendAccounts").find(
        (a) => a.unit === "input_tokens",
      );
      assert(account, "no input_tokens account");
      return { runId, remaining: Number(account.remaining) };
    };
    const first = await accounts(t + 2 * HOUR);
    assert(first.remaining >= 0 && first.remaining <= 1000, `remaining ${first.remaining}`);
    await host.end(first.runId, 1, outcome({ start: t + 2 * HOUR, inputTokens: 600 }));
    const second = await accounts(t + 3 * HOUR);
    assert(
      second.remaining >= 0 && second.remaining <= 400,
      `remaining ${second.remaining} after 600 spent`,
    );
    await host.end(
      second.runId,
      1,
      outcome({ start: t + 3 * HOUR, inputTokens: 0, outputTokens: 0 }),
    );
  });
}

// ── Batches ──────────────────────────────────────────────────────────────

async function batchValidationCases(c: FullCtx, person: Conn, taskId: string): Promise<void> {
  const { h } = c;
  await h.run("run_batch validates every item first: one bad item refuses the batch", async () => {
    const r = await person.call("run_batch", { taskId, items: [{ n: 1 }, { x: 2 }, { n: 3 }] });
    expectPublicError(r, "invalid_input", "run_batch");
    eq(list((await okCall(person, "batches", { taskId })).batches, "batches"), [], "batches");
  });
  await h.run("a stopWhen on a task with no output schema is refused", async () => {
    const r = await person.call("run_batch", {
      taskId,
      items: [{ n: 1 }],
      stopWhen: { minPassRate: 0.5, afterItems: 1 },
    });
    const code = errorBody(r).code;
    assert(code === "invalid_input" || code === "conflict", `code ${String(code)}`);
    eq(list((await okCall(person, "batches", { taskId })).batches, "batches"), [], "batches");
  });
}

async function batchCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "batch");
  const t = CLOCK_START;
  const inputSchema = { type: "object", required: ["n"], properties: { n: { type: "number" } } };
  const taskId = await createTask(person, { name: taskName(audit, "batch"), inputSchema }, "each");
  await batchValidationCases(c, person, taskId);
  let batchId = "";
  let firstBatchRun = "";
  await h.run(
    "concurrency bounds the batch's runs, and its budget is a spend account",
    async () => {
      const items = [{ n: 1 }, { n: 2 }, { n: 3 }];
      let made: Occurrence[] = [];
      made = await occurrencesOf(host, t, async () => {
        const out = await okCall(person, "run_batch", {
          taskId,
          items,
          concurrency: 1,
          budgetUsd: 1,
        });
        batchId = String(obj(out.batch, "batch").id);
      });
      assert(made.length === 1, `concurrency 1 listed ${made.length}`);
      const answer = await beginRun(host, made[0] as Occurrence, 1, t);
      const work = obj(answer.work, "work");
      assert(
        items.some((i) => canonical(i) === canonical(work.input)),
        "work.input is no item",
      );
      const usd = list(work.spendAccounts, "spendAccounts").find((a) => a.unit === "usd");
      assert(usd, "no usd account");
      assert(
        Number(usd.remaining) >= 0 && Number(usd.remaining) <= 1,
        `remaining ${String(usd.remaining)}`,
      );
      assert(Number(usd.sharedBy ?? 1) >= 1, "sharedBy");
      eq((await host.dueAll(t, t + DAY)).occurrences, [], "occurrences while one runs");
      firstBatchRun = String(answer.runId);
      await host.end(
        firstBatchRun,
        1,
        outcome({ start: t, output: "done", cost: 0.4, extra: { toolUsage: [TOOL_USAGE_ROW] } }),
      );
      const [next] = (await host.dueAll(t + MINUTE, t + DAY)).occurrences;
      assert(next, "no next item");
      const nextWork = obj((await beginRun(host, next, 1, t + MINUTE)).work, "work");
      const usd2 = list(nextWork.spendAccounts, "spendAccounts").find((a) => a.unit === "usd");
      assert(usd2, "no usd account");
      const left = Number(usd2.remaining);
      assert(left >= 0 && left <= 0.6 + 1e-9, `remaining ${left} after $0.40 spent of $1`);
    },
  );
  await h.run("batch reports counts and pages its items by index; batches lists it", async () => {
    const out = await okCall(person, "batch", { batchId, results: true, limit: 1 });
    const batch = obj(out.batch, "batch");
    const counts = obj(batch.counts, "counts");
    eq(
      Object.values(counts).reduce((a: number, b) => a + Number(b), 0),
      3,
      "counts total",
    );
    eq(
      list(out.results, "results").map((r) => r.index),
      [0],
      "first page",
    );
    eq(out.nextCursor, 1, "nextCursor");
    const page = await okCall(person, "batch", { batchId, cursor: 1, limit: 5 });
    eq(
      list(page.results, "results").map((r) => r.index),
      [1, 2],
      "next page",
    );
    const batches = list((await okCall(person, "batches", {})).batches, "batches");
    assert(
      batches.some((b) => b.id === batchId),
      "not listed",
    );
  });
  await h.run("batch shows its items' tool usage, and each item its runs'", async () => {
    const out = await okCall(person, "batch", { batchId, results: true, limit: 10 });
    eq(obj(out.batch, "batch").toolUsage, [TOOL_USAGE_ROW], "the batch's toolUsage");
    const item = list(out.results, "results").find((r) => r.runId === firstBatchRun);
    assert(item, "no item for the ended run");
    eq(item.toolUsage, [TOOL_USAGE_ROW], "the item's toolUsage");
  });
  await batchControlCases(c, host, person, taskId, batchId);
}

async function batchControlCases(
  c: FullCtx,
  host: Host,
  person: Conn,
  taskId: string,
  first: string,
) {
  const { h } = c;
  const t = CLOCK_START + HOUR;
  await h.run("cancel stops a batch: its begun run is in due's cancel", async () => {
    const running = (await host.dueAll(t, t + DAY)).cancel;
    eq(running, [], "cancel before");
    const out = await okCall(person, "batch_control", { batchId: first, action: "cancel" });
    eq(obj(out.batch, "batch").state, "cancelled", "state");
    const { cancel, occurrences } = await host.dueAll(t, t + DAY);
    eq(cancel.length, 1, "runs to cancel");
    eq(occurrences, [], "occurrences of a cancelled batch");
    await host.end(String(cancel[0]), 1, outcome({ start: t, stop: "cancelled" }));
    eq(
      obj((await okCall(person, "batch", { batchId: first })).batch, "b").state,
      "cancelled",
      "state",
    );
  });
  await h.run(
    "pause lists no new item, a queued one is skipped when claimed; resume goes on",
    async () => {
      let batchId = "";
      const made = await occurrencesOf(host, t, async () => {
        const out = await okCall(person, "run_batch", {
          taskId,
          items: [{ n: 1 }, { n: 2 }, { n: 3 }],
          concurrency: 2,
        });
        batchId = String(obj(out.batch, "b").id);
      });
      assert(made.length === 2, `concurrency 2 listed ${made.length}`);
      const [a, b] = made as [Occurrence, Occurrence];
      const running = await beginRun(host, a, 1, t);
      await okCall(person, "batch_control", { batchId, action: "pause" });
      eq((await host.dueAll(t, t + DAY)).occurrences, [], "occurrences while paused");
      eq((await host.begin(b.ref, 1, t)).decision, "skip", "the queued item's claim");
      await host.end(String(running.runId), 1, outcome({ start: t, output: "ok" }));
      const resumed = await occurrencesOf(host, t + MINUTE, () =>
        okCall(person, "batch_control", { batchId, action: "resume" }),
      );
      assert(resumed.length >= 1, "resume listed nothing");
      for (const [i, occ] of resumed.entries()) {
        const answer = await beginRun(host, occ, 1, t + MINUTE);
        await host.end(String(answer.runId), 1, outcome({ start: t + MINUTE + i, output: "ok" }));
      }
    },
  );
  await h.run("rerun_failed runs a failed item again as a new run", async () => {
    let batchId = "";
    const made = await occurrencesOf(host, t + 2 * HOUR, async () => {
      const out = await okCall(person, "run_batch", { taskId, items: [{ n: 9 }] });
      batchId = String(obj(out.batch, "b").id);
    });
    const failed = await beginRun(host, made[0] as Occurrence, 1, t + 2 * HOUR);
    const error = { code: "model_error", transient: false };
    await host.end(String(failed.runId), 1, outcome({ start: t + 2 * HOUR, stop: "error", error }));
    const done = obj((await okCall(person, "batch", { batchId })).batch, "b");
    eq([done.state, obj(done.counts, "counts").failed], ["completed", 1], "the batch");
    const again = await occurrencesOf(host, t + 3 * HOUR, () =>
      okCall(person, "batch_control", { batchId, action: "rerun_failed" }),
    );
    assert(again.length === 1, `rerun listed ${again.length}`);
    const rerun = await beginRun(host, again[0] as Occurrence, 1, t + 3 * HOUR);
    assert(rerun.runId !== failed.runId, "the rerun reused the failed run's id");
    await host.end(String(rerun.runId), 1, outcome({ start: t + 3 * HOUR, output: "ok" }));
  });
  await h.run("batch_control of an absent batch is batch_not_found", async () => {
    const r = await person.call("batch_control", { batchId: "batch_absent", action: "pause" });
    expectPublicError(r, "batch_not_found", "batch_control");
  });
}

// ── Events ───────────────────────────────────────────────────────────────

function event(id: string, now: number, extra: Obj = {}): Obj {
  return {
    id,
    source: "conformance",
    name: "thing.happened",
    level: "attention",
    title: `t-${id}`,
    receivedAt: at(now),
    ...extra,
  };
}

async function eventCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "events");
  const t = CLOCK_START;
  const offer = (taskId: string, ev: Obj, now: number) => {
    hostClock.now = now;
    return okCall(host.conn.as({ owner: c.opts.owner }), "offer_event", {
      taskId,
      event: ev,
    });
  };
  const debounceMs = 60_000;
  let taskId = "";
  let occ: Occurrence = { key: "", ref: "" };
  const titleA = marker(audit, "evA");
  const titleB = marker(audit, "evB");
  await h.run("an accepted event opens an occurrence due at its now plus debounceMs", async () => {
    taskId = await createTask(
      person,
      {
        name: taskName(audit, "event"),
        schedule: { match: { source: "conformance" }, debounceMs },
      },
      "react",
    );
    eq((await offer(taskId, event("a", t, { title: titleA }), t)).accepted, true, "accepted");
    const { occurrences } = await host.dueAll(t, t + DAY);
    assert(occurrences.length === 1, `${occurrences.length} occurrences`);
    occ = occurrences[0] as Occurrence;
    eq(occ.notBefore, at(t + debounceMs), "notBefore");
  });
  await h.run(
    "events join the pending occurrence; a repeated (source, id) adds nothing",
    async () => {
      await offer(taskId, event("a", t + 5000, { title: titleA }), t + 5000);
      eq(
        (await offer(taskId, event("b", t + 10_000, { title: titleB }), t + 10_000)).accepted,
        true,
        "b",
      );
      const { occurrences } = await host.dueAll(t + 10_000, t + DAY);
      eq(occurrences, [occ], "occurrences");
    },
  );
  await h.run("the event run carries its events in notes, never in its prompt", async () => {
    const answer = await beginRun(host, occ, 1, t + debounceMs);
    const work = obj(answer.work, "work");
    const notes = (Array.isArray(work.notes) ? work.notes : []).join("\n");
    eq(notes.split(titleA).length - 1, 1, "times the repeated event is in notes");
    assert(notes.includes(titleB), "the second event is not in notes");
    assert(!String(work.prompt).includes(titleA), "an event is in the prompt");
    eq(work.prompt, "react", "prompt");
    if (work.trigger !== undefined) eq(work.trigger, "event", "trigger");
    await host.end(String(answer.runId), 1, outcome({ start: t + debounceMs, output: "ok" }));
  });
  await eventRefusalCases(c, host, person, offer, taskId);
}

type Offer = (taskId: string, ev: Obj, now: number) => Promise<Obj>;

async function eventRefusalCases(
  c: FullCtx,
  host: Host,
  person: Conn,
  offer: Offer,
  taskId: string,
) {
  const { h, audit } = c;
  const t = CLOCK_START + DAY;
  await h.run("an event the task's match does not want is skipped", async () => {
    const out = await offer(taskId, event("x", t, { source: "elsewhere" }), t);
    eq([out.accepted, out.outcome], [false, "skipped"], "answer");
  });
  await h.run("an event for a task with no event schedule is denied", async () => {
    const plain = await createTask(person, { name: taskName(audit, "noevent") }, "x");
    const out = await offer(plain, event("y", t), t);
    eq([out.accepted, out.outcome], [false, "denied"], "answer");
  });
  await h.run("an event for an absent task is task_not_found", async () => {
    const args = { taskId: "no-such-task", event: event("z", t) };
    expectCode(await host.conn.call("offer_event", args), "task_not_found", "offer_event");
  });
  await h.run(
    "the fire ceiling, counted on the host's now, disables the task and refuses the event",
    async () => {
      const capped = await createTask(
        person,
        {
          name: taskName(audit, "ceiling"),
          schedule: { match: { source: "conformance" }, debounceMs: 1000, maxFiresPerHour: 1 },
        },
        "once an hour",
      );
      eq((await offer(capped, event("c1", t), t)).accepted, true, "the first event");
      const { occurrences } = await host.dueAll(t, t + DAY);
      assert(occurrences.length === 1, `${occurrences.length} occurrences`);
      const answer = await beginRun(host, occurrences[0] as Occurrence, 1, t + 1000);
      await host.end(String(answer.runId), 1, outcome({ start: t + 1000, output: "ok" }));
      const out = await offer(capped, event("c2", t + 10 * MINUTE), t + 10 * MINUTE);
      eq(out.accepted, false, "the event past the ceiling");
      eq(
        obj((await okCall(person, "status", { taskId: capped })).task, "task").enabled,
        false,
        "enabled",
      );
    },
  );
}

// ── Run retention ────────────────────────────────────────────────────────

/** One `delete_runs` at `now`: what it removed, and whether a repeat would remove more. */
async function deleteOnce(host: Host, now: number, endedBefore = now) {
  const out = await okCall(host.conn, "delete_runs", { endedBefore: at(endedBefore) }, { now });
  const removed = obj(out.removed, "removed");
  const [runs, tasks] = [Number(removed.runs), Number(removed.tasks)];
  assert(runs <= 1000 && tasks <= 1000, `one call removed ${canonical(removed)}`);
  assert(out.more !== true || runs + tasks > 0, "more: true with nothing removed");
  return { runs, tasks, more: out.more === true };
}

/**
 * `delete_runs` at `now`, which is the cutoff unless the call names another, repeated until
 * `more` is false, since a call may remove fewer than its bound; the sum of what went.
 */
async function deleteRuns(host: Host, now: number, endedBefore = now) {
  const removed = { runs: 0, tasks: 0 };
  for (;;) {
    const out = await deleteOnce(host, now, endedBefore);
    removed.runs += out.runs;
    removed.tasks += out.tasks;
    if (!out.more) return removed;
  }
}

/** A run of `taskId` that ended at `end`; answers its id. */
async function endedRun(
  host: Host,
  person: Conn,
  taskId: string,
  end: number,
  args: Obj = {},
): Promise<string> {
  const { runId, occ } = await requestRun(host, person, taskId, end - 1000, args);
  await beginRun(host, occ, 1, end - 1000);
  await host.end(runId, 1, outcome({ start: end - 1000, end, output: "done" }));
  return runId;
}

async function expectRunGone(person: Conn, runId: string, what: string): Promise<void> {
  expectPublicError(await person.call("run_result", { runId }), "run_not_found", what);
}

async function deleteRunsCases(c: FullCtx): Promise<void> {
  await deleteRunsCutoffCases(c);
  await deleteRunsKeptCases(c);
  await deleteRunsKeyCases(c);
  await deleteRunsBoundCase(c);
}

async function deleteRunsCutoffCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const a = scenario(c, "retention");
  const b = scenario(c, "retention", `${c.opts.owner}-b`);
  const t = CLOCK_START + HOUR;
  const cutoff = t + HOUR;
  const now = t + DAY;
  await h.run("delete_runs after the call's now is invalid_input and deletes nothing", async () => {
    const taskId = await createTask(a.person, { name: taskName(audit, "future") }, "f");
    const runId = await endedRun(a.host, a.person, taskId, t);
    const args = { endedBefore: at(now + 1) };
    expectCode(await a.host.conn.call("delete_runs", args, { now }), "invalid_input", "future");
    await runResult(a.person, runId);
  });
  await h.run("due removes nothing, however far in the future it is judged", async () => {
    const before = list((await okCall(a.person, "runs", {})).runs, "runs");
    assert(before.length > 0, "no ended run to keep");
    await a.host.dueAll(t + 200 * 365 * DAY, t + 200 * 365 * DAY);
    hostClock.now = t;
    eq(list((await okCall(a.person, "runs", {})).runs, "runs"), before, "runs");
  });
  await h.run(
    "delete_runs removes runs that ended before endedBefore, never one that ended at it, for every owner",
    async () => {
      const taskA = await createTask(a.person, { name: taskName(audit, "old a") }, "a");
      const taskB = await createTask(b.person, { name: taskName(audit, "old b") }, "b");
      const goneA = await endedRun(a.host, a.person, taskA, cutoff - 1);
      const goneB = await endedRun(b.host, b.person, taskB, t);
      const kept = await endedRun(a.host, a.person, taskA, cutoff);
      // A run that never began ended at the `now` of the call that ended it.
      const early = await requestRun(a.host, a.person, taskA, t);
      await okCall(a.person, "cancel", { runId: early.runId }, { now: cutoff - 1 });
      const late = await requestRun(a.host, a.person, taskA, t);
      await okCall(a.person, "cancel", { runId: late.runId }, { now: cutoff });
      const status = async (conn: Conn, taskId: string) =>
        obj((await okCall(conn, "status", { taskId }, { now })).task, "task");
      const before = [await status(a.person, taskA), await status(b.person, taskB)];
      const removed = await deleteRuns(a.host, now, cutoff);
      assert(removed.runs >= 3, `removed ${canonical(removed)}`);
      await expectRunGone(a.person, goneA, "a's old run");
      await expectRunGone(b.person, goneB, "b's old run");
      await expectRunGone(a.person, early.runId, "the run cancelled before the cutoff");
      await runResult(a.person, kept);
      await runResult(a.person, late.runId);
      const after = [await status(a.person, taskA), await status(b.person, taskB)];
      eq(after, before, "the saved tasks and their state");
    },
  );
  await h.run("a repeated delete_runs answers zero counts and no more", async () => {
    eq(await deleteOnce(a.host, now, cutoff), { runs: 0, tasks: 0, more: false }, "the repeat");
  });
}

async function deleteRunsKeptCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "retention-kept");
  const t = CLOCK_START;
  const later = t + 400 * DAY;
  await h.run(
    "delete_runs keeps open runs, runs of an unsettled batch, and a one-off a batch names",
    async () => {
      const queuedTask = await createTask(person, { name: taskName(audit, "queued") }, "q");
      const queued = await requestRun(host, person, queuedTask, t);
      const begunTask = await createTask(person, { name: taskName(audit, "begun") }, "b");
      const begun = await requestRun(host, person, begunTask, t);
      await beginRun(host, begun.occ, 1, t);
      let batch: Obj = {};
      const made = await occurrencesOf(host, t, async () => {
        batch = await okCall(person, "run_batch", {
          definition: inline("each"),
          items: [1, 2],
          concurrency: 1,
        });
      });
      const batchId = str(obj(batch.batch, "batch").id, "batch.id");
      const oneoff = str(obj(batch.task, "task").id, "task.id");
      const item = await beginRun(host, made[0] as Occurrence, 1, t);
      await host.end(str(item.runId, "runId"), 1, outcome({ start: t, output: "one" }));
      await okCall(person, "batch_control", { batchId, action: "pause" });
      await deleteRuns(host, later);
      eq(await execution(person, queued.runId), "queued", "the queued run");
      eq(await execution(person, begun.runId), "running", "the begun run");
      eq(await execution(person, String(item.runId)), "completed", "the paused batch's run");
      await okCall(person, "batch_control", { batchId, action: "cancel" });
      await deleteRuns(host, later);
      await expectRunGone(person, String(item.runId), "the settled batch's run");
      eq(obj((await okCall(person, "batch", { batchId })).batch, "b").id, batchId, "the batch");
      await okCall(person, "status", { taskId: oneoff });
      await okCall(person, "status", { taskId: queuedTask });
    },
  );
  await h.run(
    "after delete_runs a later claim still learns its open run was interrupted",
    async () => {
      const taskId = await createTask(person, { name: taskName(audit, "held") }, "h");
      const { runId, occ } = await requestRun(host, person, taskId, t);
      await beginRun(host, occ, 1, t);
      const want = { runId, token: 1 };
      eq((await host.begin(occ.ref, 2, t)).interrupted, want, "the second claim");
      await deleteRuns(host, later);
      eq((await host.begin(occ.ref, 3, later)).interrupted, want, "the claim after delete_runs");
    },
  );
}

async function deleteRunsKeyCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "retention-keys");
  const t = CLOCK_START;
  const cutoff = t + DAY;
  await h.run(
    "an idempotency key answers existing until delete_runs removes its run, then asks for a new run",
    async () => {
      const taskId = await createTask(person, { name: taskName(audit, "keyed") }, "k");
      const args = { idempotencyKey: "retention-key" };
      const runId = await endedRun(host, person, taskId, t + HOUR, args);
      const repeat = await okCall(person, "run", { taskId, ...args });
      eq([repeat.runId, repeat.existing], [runId, true], "before");
      await deleteRuns(host, cutoff);
      const again = await okCall(person, "run", { taskId, ...args });
      assert(again.runId !== runId && again.existing !== true, `after: ${canonical(again)}`);
      await okCall(person, "cancel", { runId: again.runId });
    },
  );
  await h.run("after delete_runs a begin_run for a removed run's ref answers skip", async () => {
    const asked = await createTask(person, { name: taskName(audit, "asked") }, "a");
    const requested = await requestRun(host, person, asked, t);
    await beginRun(host, requested.occ, 1, t);
    await host.end(requested.runId, 1, outcome({ start: t }));
    const [scheduled] = await occurrencesOf(host, t, () =>
      createTask(person, { name: taskName(audit, "timed"), schedule: { intervalMs: HOUR } }, "s"),
    );
    assert(scheduled, "the schedule listed no occurrence");
    const begun = await beginRun(host, scheduled, 1, t);
    const runId = str(begun.runId, "runId");
    await host.end(runId, 1, outcome({ start: t }));
    const now = t + 400 * DAY;
    await deleteRuns(host, now);
    await expectRunGone(person, requested.runId, "the requested run");
    await expectRunGone(person, runId, "the scheduled run");
    for (const { ref } of [requested.occ, scheduled]) {
      eq((await host.begin(ref, 2, now)).decision, "skip", `a later claim of ${ref}`);
    }
    expectCode(
      await host.conn.call("end_run", { runId, token: 1, outcome: outcome({ start: t }) }),
      "run_not_found",
      "end_run of a removed run",
    );
  });
  await h.run("delete_runs removes a one-off with its last run", async () => {
    let asked: Obj = {};
    const made = await occurrencesOf(host, t, async () => {
      asked = await okCall(person, "run", { definition: inline("once") });
    });
    const taskId = str(asked.taskId, "taskId");
    await deleteRuns(host, cutoff);
    await okCall(person, "status", { taskId });
    await beginRun(host, made[0] as Occurrence, 1, t);
    await host.end(str(asked.runId, "runId"), 1, outcome({ start: t }));
    eq((await deleteRuns(host, cutoff)).tasks, 1, "one-offs removed");
    expectPublicError(await person.call("status", { taskId }), "task_not_found", "the one-off");
  });
  await h.run(
    "an event is deduplicated until a delete_runs past when it was accepted",
    async () => {
      const taskId = await createTask(
        person,
        { name: taskName(audit, "dedup"), schedule: { match: {}, debounceMs: 1000 } },
        "e",
      );
      const offer = (now: number) =>
        okCall(host.conn, "offer_event", { taskId, event: event("seen", now) }, { now });
      const [occ] = await occurrencesOf(host, t, () => offer(t));
      assert(occ, "the event asked for no run");
      const begun = await beginRun(host, occ, 1, t + MINUTE);
      await host.end(str(begun.runId, "runId"), 1, outcome({ start: t + MINUTE }));
      const made = (now: number) => occurrencesOf(host, now, () => offer(now));
      await deleteRuns(host, t + 2 * HOUR, t);
      eq(await made(t + 2 * HOUR), [], "a repeat when the cutoff is when it was accepted");
      await deleteRuns(host, t + 2 * HOUR, t + 1);
      eq((await made(t + 2 * HOUR)).length, 1, "runs a repeat asks for past it");
    },
  );
}

/** One more than `delete_runs` removes in a call, so it takes at least two. */
const OVER_BOUND = 1001;

async function deleteRunsBoundCase(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "retention-bound");
  const t = CLOCK_START;
  await h.run("delete_runs removes at most 1000 runs a call, earliest first", async () => {
    const taskId = await createTask(person, { name: taskName(audit, "many") }, "m");
    const ids: string[] = [];
    // Ended newest first, so the order removed is by when a run ended, never by when it was asked for.
    for (let i = OVER_BOUND; i > 0; i--) {
      const runId = str((await okCall(person, "run", { taskId })).runId, "runId");
      await okCall(person, "cancel", { runId }, { now: t + i * 1000 });
      ids.push(runId);
    }
    const latest = ids[0] as string;
    let total = 0;
    for (;;) {
      const out = await deleteOnce(host, t + DAY);
      total += out.runs;
      if (!out.more) break;
      await runResult(person, latest);
    }
    eq(total, OVER_BOUND, "runs removed");
    await expectRunGone(person, latest, "the latest run");
  });
}

// ── Workspace deletion ────────────────────────────────────────────────────

async function deleteWorkspaceCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const a = scenario(c, "purge");
  const b = scenario(c, "purge", `${c.opts.owner}-b`);
  const t = CLOCK_START;
  await h.run("delete_workspace answers a person with forbidden and deletes nothing", async () => {
    const taskId = await createTask(a.person, { name: taskName(audit, "keep") }, "k");
    expectForbidden(await a.person.call("delete_workspace", {}), "delete_workspace");
    await okCall(a.person, "status", { taskId });
  });
  await h.run(
    "delete_workspace purges every owner's tasks, runs and batches, idempotently",
    async () => {
      const taskA = await createTask(a.person, { name: taskName(audit, "pa") }, "a");
      const { runId, occ } = await requestRun(a.host, a.person, taskA, t);
      const answer = await beginRun(a.host, occ, 1, t);
      await a.host.end(String(answer.runId), 1, outcome({ start: t }));
      const taskB = await createTask(b.person, { name: taskName(audit, "pb") }, "b");
      const batchId = obj(
        (await okCall(b.person, "run_batch", { taskId: taskB, items: [1] })).batch,
        "b",
      ).id;
      const out = await okCall(a.host.conn, "delete_workspace", {});
      const removed = obj(out.removed, "removed");
      assert(
        Number(removed.tasks) >= 3 && Number(removed.runs) >= 1 && Number(removed.batches) >= 1,
        `removed ${canonical(removed)}`,
      );
      expectPublicError(
        await a.person.call("status", { taskId: taskA }),
        "task_not_found",
        "a's task",
      );
      expectPublicError(await a.person.call("run_result", { runId }), "run_not_found", "a's run");
      expectPublicError(
        await b.person.call("status", { taskId: taskB }),
        "task_not_found",
        "b's task",
      );
      expectPublicError(await b.person.call("batch", { batchId }), "batch_not_found", "b's batch");
      eq(list((await okCall(b.person, "list", { kind: "all" })).tasks, "tasks"), [], "b's list");
      eq((await a.host.dueAll(t, t + DAY)).occurrences, [], "due");
      const again = await okCall(a.host.conn, "delete_workspace", {});
      eq(again.removed, { tasks: 0, runs: 0, batches: 0 }, "the second purge");
      await createTask(a.person, { name: taskName(audit, "after") }, "the workspace is the host's");
    },
  );
}

// ── nextAt ───────────────────────────────────────────────────────────────

async function nextAtCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "next-at");
  const t = CLOCK_START;
  const nine = Date.UTC(2031, 2, 1, 9, 0, 0);
  const once = t + 2 * HOUR;
  await h.run("due answers nextAt, the earliest occurrence owed after until", async () => {
    eq((await host.due(t, t + HOUR)).nextAt, null, "with nothing owed");
    await createTask(
      person,
      { name: taskName(audit, "nine"), schedule: { cron: "0 9 * * *", timezone: "UTC" } },
      "n",
    );
    await createTask(person, { name: taskName(audit, "two"), schedule: { at: at(once) } }, "o");
    eq((await host.dueAll(t, t + HOUR)).nextAt, at(once), "until before both");
    const between = await host.dueAll(t, once + HOUR);
    eq(
      between.occurrences.map((o) => o.notBefore),
      [at(once)],
      "listed between them",
    );
    eq(between.nextAt, at(nine), "until between them");
    eq((await host.dueAll(t, nine + HOUR)).nextAt, null, "until past both");
  });
  await h.run(
    "nextAt counts a requested run due later, and is the same on every page",
    async () => {
      const debounceMs = 5 * MINUTE;
      const taskId = await createTask(
        person,
        {
          name: taskName(audit, "event next"),
          schedule: { match: { source: "conformance" }, debounceMs },
        },
        "e",
      );
      hostClock.now = t;
      await okCall(host.conn, "offer_event", { taskId, event: event("n1", t) });
      eq((await host.dueAll(t, t + MINUTE)).nextAt, at(t + debounceMs), "the event's occurrence");
      for (let i = 0; i < 2; i++)
        await okCall(person, "run", {
          taskId: await createTask(person, { name: taskName(audit, `p${i}`) }, "p"),
        });
      let cursor: unknown;
      const seen: unknown[] = [];
      do {
        const page = await host.due(t, t + MINUTE, {
          limit: 1,
          ...(typeof cursor === "string" ? { cursor } : {}),
        });
        seen.push(page.nextAt);
        cursor = page.nextCursor;
      } while (typeof cursor === "string" && seen.length < 50);
      assert(seen.length >= 2, `${seen.length} pages`);
      eq(new Set(seen).size, 1, `nextAt across pages ${JSON.stringify(seen)}`);
    },
  );
  await h.run("due at the same instant answers the same: a listing changes nothing", async () => {
    const first = await host.due(t, t + DAY);
    const again = await host.due(t, t + DAY);
    eq(again, first, "the repeated listing");
  });
}

// ── Reads ────────────────────────────────────────────────────────────────

async function readCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "reads");
  const t = CLOCK_START;
  await h.run("runs filters on execution and verdict, never on a label", async () => {
    const taskId = await createTask(person, { name: taskName(audit, "filters") }, "f");
    const done = await requestRun(host, person, taskId, t);
    await beginRun(host, done.occ, 1, t);
    await host.end(done.runId, 1, outcome({ start: t, output: "ok" }));
    const failed = await requestRun(host, person, taskId, t + MINUTE);
    await beginRun(host, failed.occ, 1, t + MINUTE);
    const error = { code: "model_error", transient: false };
    await host.end(failed.runId, 1, outcome({ start: t + MINUTE, stop: "error", error }));
    const ids = async (args: Obj) =>
      list((await okCall(person, "runs", { taskId, ...args })).runs, "runs").map((r) => r.id);
    eq(await ids({ execution: "completed" }), [done.runId], "completed");
    eq(await ids({ execution: "failed" }), [failed.runId], "failed");
    eq(await ids({ execution: "cancelled" }), [], "cancelled");
    eq(await ids({ verdict: "pass" }), [], "verdict pass with no output schema");
    expectPublicError(
      await person.call("runs", { label: "Succeeded" }),
      "invalid_input",
      "a label filter",
    );
  });
  await h.run("a cursor list or runs did not give is invalid_input", async () => {
    const garbage = Buffer.from("{not json", "utf-8").toString("base64url");
    for (const tool of ["list", "runs"]) {
      for (const cursor of ["not-a-cursor!", garbage]) {
        expectPublicError(
          await person.call(tool, { cursor }),
          "invalid_input",
          `${tool} ${cursor}`,
        );
      }
    }
  });
}

// ── Delete ───────────────────────────────────────────────────────────────

async function deleteCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { host, person } = scenario(c, "delete");
  const t = CLOCK_START;
  await h.run(
    "delete cancels the task's open runs: queued ends, begun is in due's cancel",
    async () => {
      const queuedTask = await createTask(person, { name: taskName(audit, "dq") }, "q");
      const queued = await requestRun(host, person, queuedTask, t);
      const begunTask = await createTask(person, { name: taskName(audit, "db") }, "b");
      const begun = await requestRun(host, person, begunTask, t);
      await beginRun(host, begun.occ, 1, t);
      await okCall(person, "delete", { taskId: queuedTask });
      await okCall(person, "delete", { taskId: begunTask });
      eq(await execution(person, queued.runId), "cancelled", "the queued run");
      eq((await host.begin(queued.occ.ref, 1, t)).decision, "skip", "the queued run's claim");
      for (let i = 0; i < 2; i++) {
        eq((await host.dueAll(t + i * MINUTE, t + DAY)).cancel, [begun.runId], `due ${i + 1}`);
      }
      await host.end(begun.runId, 1, outcome({ start: t, stop: "cancelled" }));
      eq((await host.dueAll(t + HOUR, t + DAY)).cancel, [], "after its end_run");
      eq(await execution(person, begun.runId), "cancelled", "the begun run");
    },
  );
}

// ── Limits of the implementation ─────────────────────────────────────────

/** The most batches the quota case opens before it accepts that the implementation has no cap. */
const QUOTA_PROBE = 100;

async function quotaCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  const { person } = scenario(c, "quota");
  await h.run(
    `a run_batch past a cap on open batches is quota_exceeded and writes nothing (no cap within ${QUOTA_PROBE} passes)`,
    async () => {
      const taskId = await createTask(person, { name: taskName(audit, "quota") }, "q");
      const open = async () =>
        list((await okCall(person, "batches", { taskId, limit: 100 })).batches, "b").length;
      for (let i = 0; i < QUOTA_PROBE; i++) {
        const r = await person.call("run_batch", { taskId, items: [i], concurrency: 1 });
        if (!r.isError) continue;
        const before = await open();
        expectPublicError(r, "quota_exceeded", `batch ${i + 1}`);
        const again = await person.call("run_batch", { taskId, items: [i], concurrency: 1 });
        expectPublicError(again, "quota_exceeded", `batch ${i + 1} again`);
        eq(await open(), before, "batches after a refused run_batch");
        return;
      }
    },
  );
}

// ── Owner ids that name an object's own keys ─────────────────────────────

async function ownerKeyCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  for (const owner of ["__proto__", "constructor"]) {
    const { host, person } = scenario(c, `owner-${owner.replaceAll("_", "")}`, owner);
    const other = scenario(c, `owner-${owner.replaceAll("_", "")}`).person;
    await h.run(`an owner named ${owner} keeps its own tasks, walled like any other`, async () => {
      const mine = await createTask(person, { name: taskName(audit, owner) }, "mine");
      const theirs = await createTask(other, { name: taskName(audit, `not ${owner}`) }, "theirs");
      const listed = (conn: Conn) =>
        okCall(conn, "list", { kind: "all" }).then((o) => list(o.tasks, "tasks").map((t) => t.id));
      eq(await listed(person), [mine], `${owner}'s list`);
      eq(await listed(other), [theirs], "the other owner's list");
      expectPublicError(await other.call("status", { taskId: mine }), "task_not_found", "status");
      expectPublicError(
        await person.call("status", { taskId: theirs }),
        "task_not_found",
        "theirs",
      );
      const { occ, runId } = await requestRun(host, person, mine, CLOCK_START);
      const answer = await beginRun(host, occ, 1, CLOCK_START);
      eq(answer.taskId, mine, "taskId");
      await host.end(runId, 1, outcome({ start: CLOCK_START, output: "ok" }));
      eq(await execution(person, runId), "completed", "the run");
    });
  }
}

// ── The change hint ──────────────────────────────────────────────────────

const hintUri = (workspace: string) => `tasks://due/${workspace}`;

async function hintClient(c: FullCtx, ctx: Context): Promise<Client> {
  return newClient(c.opts, () => ctx);
}

/** Subscribe to `uri` in the negotiated era's way: `subscriptions/listen` on 2026-07-28. */
async function subscribe(client: Client, uri: string): Promise<() => Promise<void>> {
  if (client.getNegotiatedProtocolVersion() === "2026-07-28") {
    const sub = await client.listen({ resourceSubscriptions: [uri] });
    return () => sub.close();
  }
  await client.subscribeResource({ uri });
  return async () => {};
}

async function hintCases(c: FullCtx): Promise<void> {
  const { h, opts } = c;
  const { workspace, person } = scenario(c, "hint");
  const owner = opts.owner as string;
  const uri = hintUri(workspace);
  const refused: Array<[string, Context, string]> = [
    ["a person", { workspace, owner, principal: "person" }, uri],
    ["another workspace's URI", { workspace, principal: "host" }, hintUri(`${workspace}-other`)],
    ["no workspace", { principal: "host" }, uri],
  ];
  await h.run("tasks://due/<workspace> reads {} for the host of that workspace", async () => {
    const client = await hintClient(c, { workspace, principal: "host" });
    try {
      const read = await client.readResource({ uri }, { cacheMode: "bypass" });
      const text = (read.contents[0] as { text?: string } | undefined)?.text ?? "";
      eq(JSON.parse(text), {}, "contents");
    } finally {
      await client.close();
    }
  });
  await h.run(
    "reading the hint is refused to a person, another workspace and no workspace",
    async () => {
      for (const [, ctx, target] of refused) {
        const client = await hintClient(c, ctx);
        try {
          await expectRpcError(
            () => client.readResource({ uri: target }, { cacheMode: "bypass" }),
            -32602,
            "forbidden",
          );
        } finally {
          await client.close();
        }
      }
    },
  );
  await h.run(
    "subscribing to the hint is refused to a person, another workspace and no workspace",
    async () => {
      for (const [, ctx, target] of refused) {
        const client = await hintClient(c, ctx);
        try {
          await expectRpcError(() => subscribe(client, target), -32602, "forbidden");
        } finally {
          await client.close();
        }
      }
    },
  );
  await hintUpdateCase(c, workspace, person);
}

async function hintUpdateCase(c: FullCtx, workspace: string, person: Conn): Promise<void> {
  const uri = hintUri(workspace);
  await c.h.run("the host's subscription is told when due changes", async () => {
    const client = await hintClient(c, { workspace, principal: "host" });
    let updates = 0;
    client.setNotificationHandler("notifications/resources/updated", (n) => {
      if (n.params.uri === uri) updates++;
    });
    const close = await subscribe(client, uri);
    const waitFor = async (what: string, before: number) => {
      for (let i = 0; i < 100 && updates === before; i++) await Bun.sleep(20);
      assert(updates > before, `no notifications/resources/updated after ${what}`);
    };
    try {
      let n = updates;
      const taskId = await createTask(
        person,
        { name: taskName(c.audit, "hint"), schedule: { intervalMs: HOUR } },
        "h",
      );
      await waitFor("a scheduled create", n);
      n = updates;
      const runId = str((await okCall(person, "run", { taskId })).runId, "runId");
      await waitFor("a run", n);
      n = updates;
      await okCall(person, "cancel", { runId });
      await waitFor("a cancel", n);
    } finally {
      await close();
      await client.close();
    }
  });
}

// ── Closing checks ───────────────────────────────────────────────────────

async function closingCases(c: FullCtx): Promise<void> {
  const { h, audit } = c;
  await h.run("notices carry no task name, prompt, input, output or error text", async () => {
    assert(audit.calls > 0, "nothing was audited");
    eq(audit.noticeLeaks, [], "leaks");
  });
  await h.run("every error is from the contract's closed lists", async () => {
    eq(audit.errorViolations, [], "violations");
  });
  await h.run(
    "due's cancel names only runs the host began whose end_run has not landed",
    async () => {
      eq(audit.cancelViolations, [], "violations");
    },
  );
}

// ── The full run ─────────────────────────────────────────────────────────

const FLOW_GROUPS: Array<[string, (c: FullCtx) => Promise<void>]> = [
  ["forbidden", forbiddenCases],
  ["unattended", unattendedCases],
  ["scope", scopeCases],
  ["walls", wallCases],
  ["consent", consentCases],
  ["definitions", definitionCases],
  ["labels", labelCases],
  ["nextAt", nextAtCases],
  ["reads", readCases],
  ["delete", deleteCases],
  ["quota", quotaCases],
  ["owner keys", ownerKeyCases],
  ["clock", clockCases],
  ["once", onceCases],
  ["paging", pagingCases],
  ["fencing", fencingCases],
  ["run flow", runFlowCases],
  ["delivery", deliveryCases],
  ["cancel", cancelCases],
  ["assessment", assessmentCases],
  ["batches", batchCases],
  ["events", eventCases],
  ["delete_runs", deleteRunsCases],
  ["delete_workspace", deleteWorkspaceCases],
  ["hint", hintCases],
];

async function fullSuite(h: Harness, opts: RunnerOptions, audit: Audit): Promise<void> {
  const workspace = opts.workspace as string;
  const owner = opts.owner as string;
  const base = await connect(opts, { workspace, owner, principal: "host" }, audit);
  const c: FullCtx = { h, opts, audit, base, made: [] };
  try {
    await surfaceCases(c, base);
    if (!opts.scratchWorkspace) {
      for (const [group] of FLOW_GROUPS) h.skip(`${group} cases`, "no --scratch-workspace");
      return;
    }
    for (const [group, run] of FLOW_GROUPS) {
      try {
        await run(c);
      } catch (err) {
        h.results.push({ name: `${group} setup`, status: "fail", detail: String(err) });
      }
    }
    await closingCases(c);
  } finally {
    for (const ws of c.made) {
      await base.call("delete_workspace", {}, { workspace: ws }).catch(() => {});
    }
    await base.close();
  }
}

// ── Public tools, as a person ────────────────────────────────────────────

async function publicSuite(h: Harness, opts: RunnerOptions, audit: Audit): Promise<void> {
  const conn = await connect(
    opts,
    { workspace: opts.workspace, owner: opts.owner, principal: "person" },
    audit,
  );
  try {
    await h.run("tools/list matches the public tools' schemas", async () =>
      checkToolList(await conn.listTools(), PUBLIC_TOOLS),
    );
    await h.run("no private tool is listed", async () =>
      checkAbsent(await conn.listTools(), PRIVATE_TOOLS),
    );
    await h.run("a private tool called here is refused", async () => {
      let refused = false;
      try {
        refused = (await conn.call("due", privateArgs(CLOCK_START).due ?? {})).isError === true;
      } catch {
        refused = true; // a JSON-RPC error refuses too
      }
      assert(refused, "due answered");
    });
    await h.run("every public tool lists the document's annotations", async () =>
      checkAnnotations(await conn.listTools()),
    );
    await screenCases(h, conn);
    await h.run("invalid arguments are invalid_input", async () => {
      expectPublicError(await conn.call("create", {}), "invalid_input", "create");
    });
    await h.run("status of an absent task is task_not_found", async () => {
      expectPublicError(
        await conn.call("status", { taskId: "no-such-task" }),
        "task_not_found",
        "status",
      );
    });
    await h.run("create, read, update and delete a task", async () => {
      const name = `Conformance public ${Math.random().toString(36).slice(2, 10)}`;
      const taskId = await createTask(conn, { name }, "first");
      const tasks = list((await okCall(conn, "list", {})).tasks, "tasks");
      assert(
        tasks.some((t) => t.id === taskId),
        "not listed",
      );
      await okCall(conn, "update", { taskId, body: "second" });
      eq(obj((await okCall(conn, "status", { taskId })).task, "task").body, "second", "body");
      eq((await okCall(conn, "delete", { taskId })).deleted, true, "deleted");
      expectPublicError(
        await conn.call("status", { taskId }),
        "task_not_found",
        "status after delete",
      );
    });
    await h.run("the reads answer", async () => {
      for (const tool of ["runs", "upcoming", "stats", "batches"]) await okCall(conn, tool, {});
    });
    if ((opts.carriage ?? "none") === "none") {
      h.skip(
        "a write records the call's now: createdAt, updatedAt, requestedAt",
        "--carriage none: the host stamps its own now, not the runner's clock",
      );
    } else {
      await recordsCase(h, audit, conn);
    }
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
  const audit = newAudit();
  hostClock.now = CLOCK_START;
  if (opts.publicOnly) await publicSuite(h, opts, audit);
  else await fullSuite(h, opts, audit);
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
    const eqAt = kv.indexOf("=");
    if (eqAt <= 0) throw new Error(`--header wants k=v, got ${kv}`);
    headers[kv.slice(0, eqAt)] = kv.slice(eqAt + 1);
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
