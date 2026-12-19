#!/usr/bin/env bun
/**
 * Black-box conformance runner for `ai.nimblebrain.datasets` 1.1.
 *
 * It speaks only MCP to an implementation (Streamable HTTP at a URL, or stdio to a command it
 * starts), and HTTP to the upload URLs it is answered, and reads only the contract's published
 * document (`schemas/contracts/datasets/v1/contract.json`). It imports no implementation code,
 * so it checks an implementation in any language.
 *
 *   bun --no-env-file contracts/datasets/runner/conformance.ts \
 *     (--server <url> | --command <cmd> [--arg <a>]...) --workspace <id> --owner <id> \
 *     [--header <k=v>]... [--bearer-env <VAR>] [--skip <text>]... \
 *     [--max-file-bytes <n>] [--limit-seconds <n>]
 *
 * The runner plays the host: it states the host context on every call (principal, workspace,
 * owner, now) and brings each file in itself (CONTRACT.md §5), so no files implementation is
 * needed. `file_not_found` is the host's own answer and is not checked here.
 *
 *   --server <url>         the implementation's Streamable HTTP endpoint
 *   --command <cmd>        start the implementation and speak MCP on its stdio
 *   --arg <a>              an argument to --command (repeatable, in order)
 *   --header <k=v>         an extra header on every MCP request (repeatable)
 *   --bearer-env <VAR>     send `Authorization: Bearer $VAR`; the value is never printed
 *   --workspace <id>       a disposable workspace. The run also uses `<id>-other`, and purges
 *                          both with delete_workspace when it ends.
 *   --owner <id>           the scope's owner. The run also uses `<id>-other`.
 *   --skip <text>          skip every case whose name contains <text> (repeatable)
 *   --max-file-bytes <n>   the largest file the implementation loads, so `too_large` is checked
 *   --limit-seconds <n>    how long the implementation lets one query run (default 30): a query
 *                          past its limits must be stopped within this and 10 seconds more
 *
 * The expired-URL case runs when upload URLs expire within 15 seconds, and is skipped otherwise.
 *
 * Output: one line per case (`ok`, `FAIL`, `skip`), then a total. Exit 0 when no case fails, 1
 * when one does, 2 on bad arguments.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { utils, write } from "@e965/xlsx";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// ── Options and results ──────────────────────────────────────────────────

export interface RunnerOptions {
  server?: string;
  command?: string;
  args?: string[];
  /** Environment for --command; the runner's own PATH when absent. */
  env?: Record<string, string>;
  headers?: Record<string, string>;
  workspace: string;
  owner: string;
  skip?: string[];
  maxFileBytes?: number;
  limitSeconds?: number;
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

const CONTRACT_PATH = resolve(
  import.meta.dir,
  "../../../schemas/contracts/datasets/v1/contract.json",
);
const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";
/** The A2UI MCP extension `chart` names its layout under, and a layout's media type (§4). */
const A2UI_EXTENSION = "org.a2ui/ui";
const A2UI_MIME_TYPE = "application/a2ui+json";
const DEFS_PREFIX = "#/$defs/";
/** Bounds of the contract (CONTRACT.md §4, files contract §7). */
const MAX_ROWS = 200;
const MAX_ANSWER_CHARS = 40_000;
const UPLOAD_TTL_MS = 900_000;
/** Clock skew allowed between the runner and the implementation. */
const SKEW_MS = 5_000;
/** A URL that expires within this is short enough to wait out. */
const SHORT_TTL_MS = 15_000;
const DEFAULT_LIMIT_S = 30;

type Obj = Record<string, unknown>;

interface ContractTool {
  visibility: "public" | "private";
  annotations?: Record<string, boolean>;
  input: { $ref: string };
  output: { $ref: string };
}
interface ContractDocument {
  $id: string;
  version: string;
  tools: Record<string, ContractTool>;
  errors: { public: Array<{ code: string }>; private: Array<{ code: string }> };
  $defs: Record<string, Obj>;
}

const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as ContractDocument;
const TOOLS = Object.entries(CONTRACT.tools);
const CODES = {
  public: new Set(CONTRACT.errors.public.map((e) => e.code)),
  private: new Set(CONTRACT.errors.private.map((e) => e.code)),
};

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(CONTRACT);

function validateOutput(tool: string, value: unknown): void {
  const ref = CONTRACT.tools[tool]?.output.$ref;
  const validate = ref ? ajv.getSchema(new URL(ref, CONTRACT.$id).href) : undefined;
  if (!validate) throw new Error(`${tool} has no output schema`);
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
  return (
    JSON.stringify(v, (_k, val) =>
      isObj(val)
        ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
        : val,
    ) ?? "undefined"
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
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── Connection and calls ─────────────────────────────────────────────────

interface Context {
  principal?: "host" | "person";
  workspaceId?: string;
  ownerId?: string;
  now?: string;
  contractVersion?: string;
}

interface CallResult {
  isError?: boolean;
  structuredContent?: Obj;
  content?: Array<{ type: string; text?: string }>;
}

/** What the whole run watches, judged by its closing cases. */
interface Audit {
  urls: Set<string>;
  leaks: string[];
  errors: string[];
}

async function connect(opts: RunnerOptions): Promise<Client> {
  const client = new Client(
    { name: "datasets-contract-conformance", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  if (opts.command) {
    const env = opts.env ?? { PATH: process.env.PATH ?? "" };
    await client.connect(
      new StdioClientTransport({ command: opts.command, args: opts.args ?? [], env }),
    );
    return client;
  }
  if (!opts.server) throw new Error("give --server <url> or --command <cmd>");
  const extra = opts.headers ?? {};
  await client.connect(
    new StreamableHTTPClientTransport(new URL(opts.server), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        for (const [k, v] of Object.entries(extra)) headers.set(k, v);
        return fetch(input, { ...init, headers });
      },
    }),
  );
  return client;
}

/** The calls of one scope and principal. */
class Scope {
  constructor(
    readonly client: Client,
    readonly audit: Audit,
    readonly ctx: Context,
  ) {}

  /** This scope with some of its context changed; `undefined` leaves a field out. */
  as(patch: Context): Scope {
    return new Scope(this.client, this.audit, { ...this.ctx, ...patch });
  }

  async call(tool: string, args: Obj): Promise<CallResult> {
    const context = {
      now: new Date().toISOString(),
      contractVersion: CONTRACT.version,
      ...this.ctx,
    };
    const r = (await this.client.callTool(
      { name: tool, arguments: args, _meta: { [HOST_CONTEXT_META_KEY]: context } },
      { timeout: 180_000 },
    )) as CallResult;
    this.#watch(tool, r);
    return r;
  }

  /** Call a tool that must succeed, and answer its validated output. */
  async ok(tool: string, args: Obj): Promise<Obj> {
    const r = await this.call(tool, args);
    assert(!r.isError, `${tool} failed: ${textOf(r)}`);
    assert(isObj(r.structuredContent), `${tool} answered no structuredContent`);
    validateOutput(tool, r.structuredContent);
    return r.structuredContent;
  }

  /** Call a tool that must fail under one of `codes`, and answer its error text. */
  async fails(tool: string, args: Obj, ...codes: string[]): Promise<string> {
    const r = await this.call(tool, args);
    assert(r.isError, `${tool} succeeded, want ${codes.join(" or ")}`);
    const { code, error } = JSON.parse(textOf(r)) as { code: string; error: string };
    assert(codes.includes(code), `${tool} failed ${code} (${error}), want ${codes.join(" or ")}`);
    return error;
  }

  /** Every error is in the document's closed list, and no public answer or error holds a URL. */
  #watch(tool: string, r: CallResult): void {
    const visibility = CONTRACT.tools[tool]?.visibility ?? "public";
    if ((r.isError || visibility === "public") && this.#holdsUrl(r)) {
      this.audit.leaks.push(`${tool} answered an upload URL`);
    }
    if (!r.isError) return;
    const code = errorCode(textOf(r));
    if (code === null) this.audit.errors.push(`${tool}: an error is not JSON {code, error}`);
    else if (!CODES[visibility].has(code)) {
      this.audit.errors.push(`${tool}: ${code} is not in errors.${visibility}`);
    }
  }

  #holdsUrl(r: CallResult): boolean {
    const text = JSON.stringify([r.structuredContent ?? null, r.content ?? []]);
    return [...this.audit.urls].some((url) => {
      const token = url.slice(url.lastIndexOf("/") + 1);
      return text.includes(url) || (token.length >= 16 && text.includes(token));
    });
  }
}

/** The code of an error body, or null when the text is not `{code, error}`. */
function errorCode(text: string): string | null {
  try {
    const body: unknown = JSON.parse(text);
    return isObj(body) && typeof body.error === "string" && typeof body.code === "string"
      ? body.code
      : null;
  } catch {
    return null;
  }
}

const textOf = (r: CallResult) => r.content?.find((c) => c.type === "text")?.text ?? "";

// ── Files ────────────────────────────────────────────────────────────────

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface FileBody {
  id: string;
  filename: string;
  mimeType: string;
  body: Buffer;
}

let serial = 0;
const newId = () => `fl_${(++serial).toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const uri = (file: FileBody) => `files://${file.id}`;
const csv = (text: string | Buffer, filename = "export.csv", mimeType = "text/csv"): FileBody => ({
  id: newId(),
  filename,
  mimeType,
  body: Buffer.from(text),
});
const recordOf = ({ id, filename, mimeType, body }: FileBody) => ({
  file: { id, filename, mimeType, size: body.length },
});

interface Grant extends Obj {
  loadId: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

async function begin(host: Scope, file: FileBody): Promise<Grant> {
  const out = await host.ok("begin_load", recordOf(file));
  assert(out.held === false, "begin_load of a new file answered held: true");
  host.audit.urls.add(String(out.url));
  return out as Grant;
}

const put = (grant: Grant, body: Uint8Array<ArrayBuffer> | Buffer<ArrayBuffer>) =>
  fetch(grant.url, { method: "PUT", headers: grant.headers, body, redirect: "manual" });

/** Bring a file in as the host does, unless it is held. */
async function load(scope: Scope, file: FileBody): Promise<void> {
  const host = scope.as({ principal: "host" });
  const out = await host.ok("begin_load", recordOf(file));
  if (out.held) return;
  host.audit.urls.add(String(out.url));
  const res = await put(out as Grant, Buffer.from(file.body));
  assert(res.ok, `PUT answered ${res.status}`);
  await host.ok("complete_load", { loadId: out.loadId });
}

/** A ledger as a system exports it: title lines, a blank header, repeated names, a total. */
const LEDGER = `Ledger export
As of 12/17/2026

Date,Site,,Code,Amount,amount
1/15/2026,North,,00123,"1,200.50",a
2/13/2026,South,,00456,(50.00),b
2/14/2026,North,"said ""hi"", left",00123,10.25,c

3/31/2026,East,,00789,$5.00,d
Total,,,,"1,165.75",
`;

/** The same shape as a workbook: typed cells and two sheets. */
function workbook(): FileBody {
  const day = (iso: string) => Date.parse(iso) / 86_400_000 + 25_569;
  const sheet = utils.aoa_to_sheet([
    ["Posted", "Amount", "Code", "Flag"],
    [{ t: "n", v: day("2026-01-15"), z: "m/d/yy" }, { t: "n", v: 1234.5, z: "#,##0" }, 1, true],
    [{ t: "n", v: day("2026-02-01"), z: "m/d/yy" }, { t: "n", v: 1234567890123456 }, 2, false],
  ]);
  for (const cell of ["C2", "C3"]) sheet[cell].z = "00000";
  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, "Actuals");
  utils.book_append_sheet(book, utils.aoa_to_sheet([["Site"], ["North"]]), "Sites");
  const body = Buffer.from(write(book, { type: "buffer", bookType: "xlsx" }));
  return { id: newId(), filename: "book.xlsx", mimeType: XLSX_TYPE, body };
}

/** One query over one file, under the name `t`. */
const ask = (file: FileBody, sql: string, more: Obj = {}) => ({
  tables: [{ name: "t", file: uri(file), ...more }],
  sql,
});

// ── The cases ────────────────────────────────────────────────────────────

interface Run {
  opts: RunnerOptions;
  client: Client;
  audit: Audit;
  person: Scope;
  host: Scope;
  test(name: string, fn: () => Promise<void>): Promise<void>;
  skip(name: string, why: string): void;
}

async function listingCases({ test, client }: Run): Promise<void> {
  await test("tools/list serves every tool with the document's schemas and annotations", async () => {
    const { tools } = await client.listTools();
    for (const [name, entry] of TOOLS) {
      const listed = tools.find((t) => t.name === name);
      assert(listed, `${name} is not listed`);
      const at = (ref: string) => CONTRACT.$defs[ref.slice(DEFS_PREFIX.length)];
      eq(listed.inputSchema, at(entry.input.$ref), `${name} inputSchema`);
      eq(listed.outputSchema, at(entry.output.$ref), `${name} outputSchema`);
      eq(listed.annotations ?? {}, entry.annotations ?? {}, `${name} annotations`);
      assert(listed.description, `${name} has no description`);
    }
  });
  await test("chart names a layout, and resources/read answers it", async () => {
    const layout = await chartLayout(client);
    assert(layout.startsWith("a2ui://"), `the layout is ${layout}`);
    const { contents } = await client.readResource({ uri: layout });
    const [content] = contents;
    assert(content?.uri === layout, `the content's uri is ${content?.uri}`);
    assert(content.mimeType === A2UI_MIME_TYPE, `the layout's type is ${content.mimeType}`);
    const text = "text" in content ? content.text : "";
    assert(Array.isArray(JSON.parse(text)), "the layout is not a list of A2UI messages");
    let refused = false;
    await client.readResource({ uri: `${layout}-absent` }).catch(() => {
      refused = true;
    });
    assert(refused, "a resource it does not serve was answered");
  });
}

/** The layout `chart` names in its listing, under the A2UI MCP extension. */
async function chartLayout(client: Client): Promise<string> {
  const { tools } = await client.listTools();
  const meta = tools.find((t) => t.name === "chart")?._meta?.[A2UI_EXTENSION];
  const layout = isObj(meta) ? meta.resourceUri : undefined;
  assert(typeof layout === "string", "chart names no layout in its listing");
  return layout;
}

async function scopeCases(run: Run): Promise<void> {
  const { test, person, host } = run;
  const file = csv(LEDGER);
  const calls: Array<[string, Obj]> = [
    ["describe", { file: uri(file) }],
    ["query", ask(file, "select 1")],
    ["chart", { ...ask(file, "select 1 as a, 2 as b"), mark: "bar", x: "a", y: ["b"] }],
    ["begin_load", recordOf(file)],
    ["complete_load", { loadId: "x" }],
  ];
  await test("an unknown tool is unknown_tool", async () => {
    await host.fails("no_such_tool", {}, "unknown_tool");
  });
  await test("a private tool answers a person forbidden, before input and scope", async () => {
    const nobody = person.as({ workspaceId: undefined, ownerId: undefined });
    for (const [tool, entry] of TOOLS) {
      if (entry.visibility === "private") await nobody.fails(tool, { junk: 1 }, "forbidden");
    }
  });
  await test("a call with no workspace, owner or now is scope_missing", async () => {
    for (const [tool, args] of calls) {
      for (const missing of ["workspaceId", "ownerId", "now"] as const) {
        await host.as({ [missing]: undefined }).fails(tool, args, "scope_missing");
      }
    }
    await host.as({ workspaceId: undefined }).fails("delete_workspace", {}, "scope_missing");
    await host.as({ now: undefined }).fails("delete_workspace", {}, "scope_missing");
  });
  await test("arguments off the schema are invalid_input", async () => {
    const bad: Array<[string, Obj]> = [
      ["describe", {}],
      ["describe", { file: "/etc/hosts" }],
      ["describe", { file: "files://../x" }],
      ["describe", { file: uri(file), headerRow: -1 }],
      ["query", { tables: [], sql: "select 1" }],
      ["query", { tables: [{ name: "Not Allowed", file: uri(file) }], sql: "select 1" }],
      ["query", { tables: Array(6).fill({ name: "t", file: uri(file) }), sql: "select 1" }],
      ["query", ask(file, "")],
      ["chart", ask(file, "select 1 as a, 2 as b")],
      ["chart", { ...ask(file, "select 1 as a, 2 as b"), mark: "pie", x: "a", y: ["b"] }],
      ["chart", { ...ask(file, "select 1 as a, 2 as b"), mark: "bar", x: "a", y: [] }],
      [
        "chart",
        { ...ask(file, "select 1 as a"), mark: "bar", x: "a", y: ["a", "a", "a", "a", "a"] },
      ],
      ["chart", { ...ask(file, "select 1 as a, 2 as b"), mark: "bar", x: "a", y: "b" }],
      ["begin_load", { file: { id: "../x", filename: "a", mimeType: "text/csv", size: 1 } }],
      ["begin_load", { ...recordOf(file), extra: 1 }],
      ["complete_load", {}],
      ["delete_workspace", { ownerId: "u" }],
    ];
    for (const [tool, args] of bad) await host.fails(tool, args, "invalid_input");
    const twice = { name: "t", file: uri(file) };
    await host.fails("query", { tables: [twice, twice], sql: "select 1" }, "invalid_input");
  });
  await test("a contractVersion the server does not meet is refused version_unsupported", async () => {
    for (const contractVersion of ["1.999", "2.0"]) {
      const refused = await host
        .as({ contractVersion })
        .call("describe", { file: uri(file) })
        .then(
          () => null,
          (err: { code?: number; data?: { code?: string } }) => err,
        );
      eq(refused?.code, -32602, "the protocol error");
      eq(refused?.data?.code, "version_unsupported", "its data.code");
    }
  });
}

async function loadCases(run: Run): Promise<void> {
  const { test, skip, person, host, opts } = run;
  await test("a load end to end: begin_load, PUT, complete_load, held", async () => {
    const file = csv(LEDGER);
    await person.fails("describe", { file: uri(file) }, "not_loaded");
    const grant = await begin(host, file);
    const ttl = Date.parse(grant.expiresAt) - Date.now();
    assert(ttl > -SKEW_MS && ttl <= UPLOAD_TTL_MS + SKEW_MS, `the URL lives ${ttl} ms`);
    assert((await put(grant, Buffer.from(file.body))).ok, "the PUT was refused");
    eq(await host.ok("complete_load", { loadId: grant.loadId }), { held: true }, "complete_load");
    eq(await host.ok("begin_load", recordOf(file)), { held: true }, "begin_load again");
    await person.ok("describe", { file: uri(file) });
  });
  await test("a type that is no table is unsupported_type, and no load opens", async () => {
    for (const [filename, mimeType] of [
      ["a.pdf", "application/pdf"],
      ["a.bin", "application/octet-stream"],
    ] as const) {
      const file = csv("x", filename, mimeType);
      await host.fails("begin_load", recordOf(file), "unsupported_type");
    }
  });
  await test("complete_load without the whole body is load_incomplete", async () => {
    const file = csv(LEDGER);
    const grant = await begin(host, file);
    await host.fails("complete_load", { loadId: grant.loadId }, "load_incomplete");
    await put(grant, Buffer.from(file.body.subarray(1)));
    await host.fails("complete_load", { loadId: grant.loadId }, "load_incomplete");
    await person.fails("describe", { file: uri(file) }, "not_loaded");
  });
  await test("a PUT longer than the declared size is refused 4xx", async () => {
    const file = csv(LEDGER);
    const res = await put(await begin(host, file), Buffer.concat([file.body, Buffer.from("x")]));
    assert(res.status >= 400 && res.status < 500, `it answered ${res.status}`);
  });
  await test("an upload URL takes only a PUT with its own token", async () => {
    const grant = await begin(host, csv(LEDGER));
    const get = await fetch(grant.url, { redirect: "manual" });
    assert(get.status >= 400, `a GET answered ${get.status}`);
    const last = grant.url.at(-1) === "A" ? "B" : "A";
    const forged = { ...grant, url: `${grant.url.slice(0, -1)}${last}` };
    const res = await put(forged, Buffer.from("x"));
    assert(res.status >= 400, `a changed token answered ${res.status}`);
  });
  await test("complete_load of an unknown load, or another scope's, is load_not_found", async () => {
    await host.fails("complete_load", { loadId: "nope" }, "load_not_found");
    const file = csv(LEDGER);
    const grant = await begin(host, file);
    await put(grant, Buffer.from(file.body));
    const other = host.as({ ownerId: `${opts.owner}-other` });
    await other.fails("complete_load", { loadId: grant.loadId }, "load_not_found");
  });
  const tooLarge = "a file over the limit is too_large before any byte moves";
  if (opts.maxFileBytes === undefined) skip(tooLarge, "give --max-file-bytes");
  else {
    const size = opts.maxFileBytes + 1;
    await test(tooLarge, async () => {
      const { file } = recordOf(csv(LEDGER));
      await host.fails("begin_load", { file: { ...file, size } }, "too_large");
    });
  }
  const expired = "a PUT begun after expiresAt is refused";
  const grant = await begin(host, csv(LEDGER));
  const left = Date.parse(grant.expiresAt) - Date.now();
  if (left > SHORT_TTL_MS) skip(expired, "upload URLs live longer than 15 s");
  else {
    await test(expired, async () => {
      await sleep(left + 1_000);
      const res = await put(grant, Buffer.from("x"));
      assert(res.status >= 400, `it answered ${res.status}`);
    });
  }
}

async function tableCases(run: Run): Promise<void> {
  const { test, person } = run;
  const ledger = csv(LEDGER);
  const book = workbook();
  await load(person, ledger);
  await load(person, book);

  await test("describe finds the header under title lines and names every column once", async () => {
    const d = await person.ok("describe", { file: uri(ledger) });
    eq(d.sheet, null, "sheet");
    eq(d.sheets, [], "sheets");
    eq(d.headerRow, 4, "headerRow");
    eq(d.rows, 5, "rows");
    const names = (d.columns as Obj[]).map((c) => String(c.name));
    eq(names.slice(0, 5), ["Date", "Site", "column_3", "Code", "Amount"], "names");
    eq(new Set(names.map((n) => n.toLowerCase())).size, 6, "distinct names");
    const select = names.map((n) => `"${n.replaceAll('"', '""')}"`).join(", ");
    const q = await person.ok("query", ask(ledger, `select ${select} from t`));
    eq(q.columns, names, "the names query accepts");
  });
  await test("every cell is text as the file has it, and no filled row is dropped", async () => {
    const q = await person.ok("query", ask(ledger, 'select "Code", "Amount", column_3 from t'));
    eq(
      q.rows,
      [
        ["00123", "1,200.50", null],
        ["00456", "(50.00)", null],
        ["00123", "10.25", 'said "hi", left'],
        ["00789", "$5.00", null],
        [null, "1,165.75", null],
      ],
      "rows",
    );
  });
  await test("describe points at the total row by its place in the table", async () => {
    const d = await person.ok("describe", { file: uri(ledger) });
    eq(d.oddRowCount, 1, "oddRowCount");
    const [odd] = d.oddRows as Array<{ row: number; cells: unknown[] }>;
    eq(odd?.cells[0], "Total", "the odd row");
    if (d.dialect !== "duckdb") return;
    const q = await person.ok(
      "query",
      ask(ledger, `select "Date" from t where rowid = ${odd?.row}`),
    );
    eq(q.rows, [["Total"]], "the row rowid names");
  });
  await test("a date that does not say its order answers each format that reads it", async () => {
    const file = csv("d,n\n1/2/2026,1\n3/4/2026,2\n5/6/2026,3\n");
    await load(person, file);
    const d = await person.ok("describe", { file: uri(file) });
    const [date] = d.columns as Obj[];
    eq(date?.looksLike, "date", "looksLike");
    const formats = (date?.formats ?? []) as string[];
    assert(formats.length > 1, `formats ${JSON.stringify(formats)}`);
  });
  await test("headerRow overrides the one found, 0 means none, past the end is refused", async () => {
    const d = await person.ok("describe", { file: uri(ledger), headerRow: 5 });
    eq([d.headerRow, d.rows], [5, 4], "headerRow 5");
    const none = await person.ok("query", ask(ledger, "select count(*) from t", { headerRow: 0 }));
    eq(none.rows, [["8"]], "every filled row");
    await person.fails("describe", { file: uri(ledger), headerRow: 99 }, "invalid_input");
  });
  await test("a workbook's cells are their stored values, sheet by sheet", async () => {
    const d = await person.ok("describe", { file: uri(book) });
    eq(d.sheet, "Actuals", "the first sheet");
    eq(
      d.sheets,
      [
        { name: "Actuals", rows: 2 },
        { name: "Sites", rows: 1 },
      ],
      "sheets",
    );
    const q = await person.ok("query", ask(book, 'select "Posted", "Amount", "Code" from t'));
    eq(
      q.rows,
      [
        ["2026-01-15", "1234.5", "00001"],
        ["2026-02-01", "1234567890123456", "00002"],
      ],
      "rows",
    );
    const sites = await person.ok("query", ask(book, "select * from t", { sheet: "Sites" }));
    eq(sites.rows, [["North"]], "the second sheet");
  });
  await test("a sheet the file does not have is sheet_not_found, naming those it has", async () => {
    const error = await person.fails(
      "describe",
      { file: uri(book), sheet: "X" },
      "sheet_not_found",
    );
    assert(error.includes("Actuals") && error.includes("Sites"), `it says ${error}`);
    await person.fails("describe", { file: uri(ledger), sheet: "X" }, "sheet_not_found");
  });
  await test("a file that cannot be read as a table is load_failed", async () => {
    for (const file of [csv(""), csv("not a zip", "a.xlsx", XLSX_TYPE)]) {
      await load(person, file);
      await person.fails("describe", { file: uri(file) }, "load_failed");
    }
  });
}

async function queryCases(run: Run): Promise<void> {
  const { test, person, opts } = run;
  const ledger = csv(LEDGER);
  const book = workbook();
  const rows = Array.from({ length: 5_000 }, (_, i) => `${i},${"x".repeat(60)}`);
  const long = csv(`n,text\n${rows.join("\n")}\n`);
  const names = Array.from({ length: 1_500 }, (_, i) => `a rather long column name ${i}`);
  const wide = csv(`${names.join(",")}\n${names.map(() => "some text").join(",")}\n`);
  for (const file of [ledger, book, long, wide]) await load(person, file);

  await test("a query joins tables of two files and answers decimals as text", async () => {
    const q = await person.ok("query", {
      tables: [
        { name: "a", file: uri(ledger) },
        { name: "b", file: uri(book), sheet: "Sites" },
      ],
      sql: `select b."Site", sum(cast(replace(a."Amount", ',', '') as decimal(18,2))) as total
            from a join b on a."Site" = b."Site" group by 1`,
    });
    eq(q.columns, ["Site", "total"], "columns");
    eq(q.rows, [["North", "1210.75"]], "rows");
    eq([q.rowCount, q.truncated], [1, false], "rowCount and truncated");
    eq(
      q.tables,
      [
        { name: "a", rows: 5 },
        { name: "b", rows: 1 },
      ],
      "tables",
    );
  });
  await test("a result is cut at 200 rows and at 40,000 characters, between rows", async () => {
    const many = await person.ok("query", ask(long, "select n from t"));
    eq([many.rowCount, many.truncated], [MAX_ROWS, true], "rows");
    const exact = await person.ok("query", ask(long, `select n from t limit ${MAX_ROWS}`));
    eq([exact.rowCount, exact.truncated], [MAX_ROWS, false], "exactly the bound");
    const wide = await person.ok("query", ask(long, "select repeat(text, 20) from t"));
    const chars = JSON.stringify(wide).length;
    assert(chars <= MAX_ANSWER_CHARS, `the answer holds ${chars} characters`);
    assert(
      wide.truncated === true && (wide.rows as unknown[]).length > 1,
      "it was not cut by size",
    );
    await person.fails(
      "query",
      ask(long, "select repeat(text, 1000) from t limit 1"),
      "query_failed",
    );
  });
  await test("describe holds the same bound on a wide table, saying what it left out", async () => {
    const d = await person.ok("describe", { file: uri(wide) });
    const chars = JSON.stringify(d).length;
    assert(chars <= MAX_ANSWER_CHARS, `the answer holds ${chars} characters`);
    eq((d.columns as unknown[]).length + Number(d.columnsOmitted), 1_500, "columns accounted for");
  });
  await test("column names alone over the bound are query_failed, with no row to answer", async () => {
    await person.fails("query", ask(wide, "select * from t where false"), "query_failed");
    const few = await person.ok("query", ask(wide, `select "${names[0]}" from t where false`));
    eq([few.columns, few.rows], [[names[0]], []], "a result of no rows");
  });
  await test("anything but one SELECT is query_refused, and the server still answers", async () => {
    for (const sql of [
      "select 1; select 2",
      "drop table t",
      "delete from t",
      "insert into t select * from t",
      "create table u as select 1",
      "copy t to '/tmp/datasets-conformance.csv'",
      "attach '/tmp/datasets-conformance.db'",
      "install httpfs",
      "load httpfs",
      "set threads = 64",
      "set enable_external_access = true",
    ]) {
      await person.fails("query", ask(ledger, sql), "query_refused");
    }
    await person.ok("query", ask(ledger, "select count(*) from t"));
  });
  await test("a query reaches no file, address or table of another call", async () => {
    for (const from of [
      "'/etc/hosts'",
      "read_csv('/etc/hosts')",
      "read_text('/etc/hosts')",
      "glob('/*')",
      "read_csv('https://example.com/a.csv')",
      "a",
    ]) {
      const sql = `select * from ${from}`;
      await person.fails("query", ask(ledger, sql), "query_refused", "query_failed");
    }
  });
  await test("the engine's message comes back, so the SQL can be corrected", async () => {
    const error = await person.fails("query", ask(ledger, "select nosuch from t"), "query_failed");
    assert(error.includes("nosuch"), `it says ${error}`);
  });
  const within = ((opts.limitSeconds ?? DEFAULT_LIMIT_S) + 10) * 1000;
  for (const [what, sql] of [
    ["runs without end", "select count(*) from t a, t b, t c, t d where length(a.n || d.n) = 0"],
    [
      "allocates without bound",
      "select length(string_agg(a.text || b.text, '')) from t a, t b, t c",
    ],
  ] as const) {
    await test(`a query that ${what} is limit_exceeded, and the server still answers`, async () => {
      const start = Date.now();
      await person.fails("query", ask(long, sql), "limit_exceeded");
      const took = Date.now() - start;
      assert(took < within, `it took ${took} ms`);
      await person.ok("query", ask(ledger, "select 1"));
    });
  }
}

async function chartCases(run: Run): Promise<void> {
  const { test, person } = run;
  const ledger = csv("site,amount\nNorth,10.50\nSouth,4\nNorth,2\nEast,\n");
  await load(person, ledger);
  const draw = (sql: string, more: Obj) => ({ ...ask(ledger, sql), mark: "bar", ...more });
  const BY_SITE =
    "select site, sum(cast(nullif(amount, '') as decimal(18,2))) as spent, count(*) as n " +
    "from t group by site order by site";

  await test("chart answers the result's shape, and its rows in its text", async () => {
    const call = draw(BY_SITE, { x: "site", y: ["spent"] });
    const result = await person.call("chart", call);
    assert(!result.isError, `chart failed: ${textOf(result)}`);
    const out = await person.ok("chart", call);
    eq(out.columns, ["site", "spent", "n"], "columns");
    eq(out.rowCount, 3, "rowCount");
    eq(out.truncated, false, "truncated");
    eq(out.tables, [{ name: "t", rows: 4 }], "tables");
    assert(typeof out.title === "string" && out.title.length > 0, "it has no title");
    assert(isObj(out.view), "it has no view");
    const told = JSON.parse(textOf(result)) as Obj;
    const asked = await person.ok("query", ask(ledger, BY_SITE));
    for (const key of ["columns", "rows", "rowCount", "truncated", "tables"]) {
      eq(told[key], asked[key], `the text's ${key}`);
    }
    assert(isObj(told.chart) && told.chart.mark === "bar", "the text does not say what was drawn");
    eq(told.chart.title, out.title, "the text's title");
  });
  await test("chart takes the caller's title, several y, and a series", async () => {
    const titled = await person.ok(
      "chart",
      draw(BY_SITE, { x: "site", y: ["spent"], title: "Spend" }),
    );
    eq(titled.title, "Spend", "title");
    await person.ok("chart", draw(BY_SITE, { x: "site", y: ["spent", "n"], mark: "line" }));
    await person.ok(
      "chart",
      draw("select site, rowid as r, 1 as one from t", {
        x: "r",
        y: ["one"],
        series: "site",
        mark: "point",
      }),
    );
  });
  await test("chart draws a column whatever its name, and an empty y as a gap", async () => {
    const sql =
      "select site as \"Site.Name [x]\", sum(cast(nullif(amount, '') as decimal(18,2))), " +
      'count(*) as "it\'s 100%" from t group by site order by site';
    const { columns } = await person.ok("query", ask(ledger, sql));
    assert(Array.isArray(columns) && columns.length === 3, "the query answered no columns");
    const [site, spent, share] = columns as string[];
    const out = await person.ok("chart", draw(sql, { x: site, y: [spent, share] }));
    eq(out.columns, columns, "columns");
    eq(out.rowCount, 3, "rowCount");
  });
  await test("a chart of no rows is still a chart", async () => {
    const out = await person.ok("chart", draw(`${BY_SITE} limit 0`, { x: "site", y: ["spent"] }));
    eq(out.rowCount, 0, "rowCount");
  });
  await test("a cut result says so", async () => {
    const long = csv(`n\n${Array.from({ length: 300 }, (_, i) => i).join("\n")}\n`);
    await load(person, long);
    const out = await person.ok("chart", {
      ...ask(long, "select n, cast(n as integer) as v from t order by v"),
      mark: "line",
      x: "n",
      y: ["v"],
    });
    eq(out.truncated, true, "truncated");
    eq(out.rowCount, 200, "rowCount");
  });
  await test("a chart that cannot be drawn is invalid_input, naming what to correct", async () => {
    const lacks = await person.fails(
      "chart",
      draw(BY_SITE, { x: "nosuch", y: ["spent"] }),
      "invalid_input",
    );
    assert(lacks.includes("spent"), `it does not list the columns: ${lacks}`);
    await person.fails("chart", draw(BY_SITE, { x: "site", y: ["nosuch"] }), "invalid_input");
    await person.fails(
      "chart",
      draw(BY_SITE, { x: "site", y: ["spent"], series: "nosuch" }),
      "invalid_input",
    );
    await person.fails("chart", draw(BY_SITE, { x: "site", y: ["site"] }), "invalid_input");
    await person.fails(
      "chart",
      draw(BY_SITE, { x: "site", y: ["spent", "spent"] }),
      "invalid_input",
    );
    await person.fails(
      "chart",
      draw(BY_SITE, { x: "site", y: ["spent", "n"], series: "site" }),
      "invalid_input",
    );
    await person.fails(
      "chart",
      draw("select site, amount, amount from t", { x: "site", y: ["amount"] }),
      "invalid_input",
    );
    const text = await person.fails(
      "chart",
      draw("select site, '$' || amount as amount from t where amount <> ''", {
        x: "site",
        y: ["amount"],
      }),
      "invalid_input",
    );
    assert(
      text.includes("amount") && text.includes("$10.50"),
      `it does not name the value: ${text}`,
    );
  });
  await test("chart's SQL is held to query's rules", async () => {
    await person.fails("chart", draw("drop table t", { x: "a", y: ["b"] }), "query_refused");
    await person.fails("chart", draw("select nosuch from t", { x: "a", y: ["b"] }), "query_failed");
    await person.fails(
      "chart",
      {
        tables: [{ name: "t", file: uri(ledger), sheet: "Nope" }],
        sql: "select 1",
        mark: "bar",
        x: "a",
        y: ["b"],
      },
      "sheet_not_found",
    );
  });
}

async function wallCases(run: Run): Promise<void> {
  const { test, person, host, opts, audit } = run;
  const elsewhere = { workspaceId: `${opts.workspace}-other` };
  await test("a file loaded for one owner or workspace is not_loaded for another", async () => {
    const file = csv(LEDGER);
    await load(person, file);
    for (const other of [{ ownerId: `${opts.owner}-other` }, elsewhere]) {
      await person.as(other).fails("describe", { file: uri(file) }, "not_loaded");
      await person.as(other).fails("query", ask(file, "select 1"), "not_loaded");
      const again = await host.as(other).ok("begin_load", recordOf(file));
      eq(again.held, false, "held for another");
    }
  });
  await test("delete_workspace drops every owner's files and no other workspace's", async () => {
    await host.ok("delete_workspace", {});
    const [a, b, c] = [csv(LEDGER), csv(LEDGER), csv(LEDGER)];
    await load(person, a);
    await load(person.as({ ownerId: `${opts.owner}-other` }), b);
    await load(person.as(elsewhere), c);
    const open = await begin(host, csv(LEDGER));
    const purge = host.as({ ownerId: undefined });
    eq(await purge.ok("delete_workspace", {}), { removed: { bodies: 2 } }, "the purge");
    eq(await purge.ok("delete_workspace", {}), { removed: { bodies: 0 } }, "a second purge");
    await person.fails("describe", { file: uri(a) }, "not_loaded");
    await host.fails("complete_load", { loadId: open.loadId }, "load_not_found");
    await person.as(elsewhere).ok("describe", { file: uri(c) });
  });
  await test("no public answer or error carries an upload URL", async () => {
    eq(audit.leaks, [], "leaks");
  });
  await test("every error is JSON {code, error} with a code of the document", async () => {
    eq(audit.errors, [], "violations");
  });
}

// ── Running them ─────────────────────────────────────────────────────────

export async function runConformance(opts: RunnerOptions): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const record = (r: CaseResult) => {
    results.push(r);
    const tag = r.status === "pass" ? "ok  " : r.status === "fail" ? "FAIL" : "skip";
    opts.log?.(`${tag}  ${r.name}${r.detail ? ` (${r.detail})` : ""}`);
  };
  const client = await connect(opts);
  const audit: Audit = { urls: new Set(), leaks: [], errors: [] };
  const host = new Scope(client, audit, {
    principal: "host",
    workspaceId: opts.workspace,
    ownerId: opts.owner,
  });
  const run: Run = {
    opts,
    client,
    audit,
    host,
    person: host.as({ principal: "person" }),
    async test(name, fn) {
      if (opts.skip?.some((text) => name.includes(text))) {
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
    skip: (name, why) => record({ name, status: "skip", detail: why }),
  };
  try {
    for (const cases of [
      listingCases,
      scopeCases,
      loadCases,
      tableCases,
      queryCases,
      chartCases,
      wallCases,
    ]) {
      await cases(run);
    }
  } finally {
    for (const workspaceId of [opts.workspace, `${opts.workspace}-other`]) {
      await host
        .as({ workspaceId })
        .call("delete_workspace", {})
        .catch(() => {});
    }
    await client.close();
  }
  return results;
}

function parseArgs(argv: string[]): RunnerOptions {
  // Every option takes a value, so they are read in pairs: the value of --arg may look like one.
  const given: Array<{ name: string; value: string }> = [];
  for (let i = 0; i < argv.length; i += 2) {
    const [name = "", value] = argv.slice(i, i + 2);
    if (!name.startsWith("--") || value === undefined) throw new Error(`${name} wants a value`);
    given.push({ name: name.slice(2), value });
  }
  const many = (name: string) => given.filter((o) => o.name === name).map((o) => o.value);
  const one = (name: string) => many(name)[0];
  const count = (name: string) => {
    const value = one(name);
    if (value === undefined) return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${name} wants a positive integer`);
    return n;
  };
  const headers: Record<string, string> = {};
  for (const kv of many("header")) {
    const at = kv.indexOf("=");
    if (at <= 0) throw new Error(`--header wants k=v, got ${kv}`);
    headers[kv.slice(0, at)] = kv.slice(at + 1);
  }
  const bearer = one("bearer-env");
  if (bearer) {
    const token = process.env[bearer];
    if (!token) throw new Error(`--bearer-env ${bearer}: the variable is empty`);
    headers.authorization = `Bearer ${token}`;
  }
  const workspace = one("workspace");
  const owner = one("owner");
  if (!workspace || !owner) throw new Error("--workspace and --owner are required");
  return {
    server: one("server"),
    command: one("command"),
    args: many("arg"),
    headers,
    workspace,
    owner,
    skip: many("skip"),
    maxFileBytes: count("max-file-bytes"),
    limitSeconds: count("limit-seconds"),
    log: (line) => process.stdout.write(`${line}\n`),
  };
}

if (import.meta.main) {
  let results: CaseResult[] = [];
  try {
    results = await runConformance(parseArgs(process.argv.slice(2)));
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
