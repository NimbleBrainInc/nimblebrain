#!/usr/bin/env -S bun --no-env-file
/**
 * One-off import: a work directory in `main`'s layout into the `next/engine` plugins.
 *
 *   bun --no-env-file scripts/one-off/import-main-data.ts \
 *     --source <main work dir> --target <next/engine work dir> --archive-copy <dir> [--apply]
 *
 * Per AGENTS.md this lives on a work branch only: run it (dry run, then apply with the
 * runtime stopped) against each deployment, then delete it.
 *
 * - Dry run (default): imports into a scratch work dir (`--scratch`, default a temp dir) and
 *   prints the report. Nothing under `--target` or `--source` is written.
 * - `--apply`: refuses while a runtime holds `<target>/queue/queue.lock`, holds that lock
 *   itself while it runs, copies `<source>/archived/` to `--archive-copy` first, then
 *   imports into `--target`. It never writes under `--source` unless source and target are
 *   the same directory, and then only `workspaces/<ws>/workspace.json` (routes), after
 *   copying it to `workspace.json.pre-import`.
 * - Idempotent: a conversation already stored is completed or skipped by its `seq`, a file
 *   row already in `state.json` is kept, a task is found by its name, a consent record is
 *   replaced with the same value, and routes are always rewritten from `.pre-import`.
 *
 * The plugins are started from their `mcp.json` through the kernel's own resolver and
 * called over stdio with the host context in `_meta`, as the runtime calls them.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { isAllowed } from "../../packages/files/src/mime.ts";
import { isStorableEventType, MODEL_BOUND } from "../../src/conversation/types.ts";
import { checkConfiguredPlugins } from "../../src/plugins/index.ts";
import type { RunConsents } from "../../src/providers/consent/types.ts";
import { openRunConsents } from "../../src/runtime/run-consent.ts";

// ── Arguments ─────────────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    source: { type: "string" },
    target: { type: "string" },
    "archive-copy": { type: "string" },
    apply: { type: "boolean", default: false },
    scratch: { type: "string" },
    report: { type: "string" },
    "default-timezone": { type: "string", default: "Pacific/Honolulu" },
    "owner-quota-bytes": { type: "string" },
    "max-file-bytes": { type: "string", default: String(25 * 1024 * 1024) },
    "allowed-models": { type: "string" },
    workspace: { type: "string", multiple: true },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

const USAGE = `usage: bun --no-env-file scripts/one-off/import-main-data.ts \\
  --source <main work dir> --target <next/engine work dir> --archive-copy <dir> [--apply]
  [--scratch <dir>]            dry run's work dir (default: a new temp dir)
  [--report <file.json>]       write the full report as JSON
  [--default-timezone <iana>]  main's default for an un-zoned cron: the deployment's NB_TIMEZONE (default Pacific/Honolulu)
  [--owner-quota-bytes <n>]    report owners over the files quota (imported anyway)
  [--max-file-bytes <n>]       report files over the per-file max (imported anyway; default 25 MiB)
  [--allowed-models a,b]       report conversation and task models outside this list
  [--workspace <id>]           only these workspaces (repeatable)`;

if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!args.source || !args.target || !args["archive-copy"]) {
  console.error(`${USAGE}\n\n--source, --target and --archive-copy are required.`);
  process.exit(2);
}

const SOURCE = resolve(args.source);
const TARGET = resolve(args.target);
const ARCHIVE_COPY = resolve(args["archive-copy"]);
const APPLY = args.apply === true;
const DEFAULT_TZ = args["default-timezone"] as string;
const QUOTA = args["owner-quota-bytes"] ? Number(args["owner-quota-bytes"]) : null;
const MAX_FILE = Number(args["max-file-bytes"]);
const ALLOWED_MODELS = args["allowed-models"]
  ? new Set(
      args["allowed-models"]
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean),
    )
  : null;
const ONLY = args.workspace ? new Set(args.workspace) : null;
/** One instant for every task decision and the report. */
const IMPORT_NOW = new Date().toISOString();

// ── Report ────────────────────────────────────────────────────────────────

type Kind = "conversation" | "file" | "folder" | "task" | "route" | "workspace" | "archive";

interface Item {
  workspaceId: string;
  ownerId?: string;
  kind: Kind;
  id: string;
  name?: string;
  reason: string;
}

interface Counts {
  source: number;
  imported: number;
  alreadyPresent: number;
  refused: number;
  notCarried: number;
}

const zero = (): Counts => ({
  source: 0,
  imported: 0,
  alreadyPresent: 0,
  refused: 0,
  notCarried: 0,
});

const report = {
  mode: APPLY ? "apply" : "dry-run",
  source: SOURCE,
  target: TARGET,
  writtenTo: "",
  importInstant: IMPORT_NOW,
  defaultTimezone: DEFAULT_TZ,
  archive: {} as Record<string, unknown>,
  counts: {} as Record<string, Record<string, Record<string, Counts>>>,
  sourceDetail: {} as Record<string, Record<string, unknown>>,
  eventRenames: {} as Record<string, number>,
  eventsDropped: {} as Record<string, number>,
  refusals: [] as Item[],
  adjustments: [] as Item[],
  notCarried: [] as Item[],
  conflicts: [] as Item[],
  idMap: {
    tasks: [] as Array<{
      workspaceId: string;
      ownerId: string;
      from: string;
      to: string;
      name: string;
    }>,
    conversations: [] as Array<{ workspaceId: string; ownerId: string; id: string }>,
    files: [] as Array<{ workspaceId: string; ownerId: string; id: string }>,
    folders: [] as Array<{ workspaceId: string; ownerId: string; id: string }>,
  },
  routes: [] as Array<{ workspaceId: string; routeId: string; from: string; to: string | null }>,
  overQuota: [] as Array<{ workspaceId: string; ownerId: string; bytes: number }>,
  modelsOutsideAllowlist: [] as Array<{
    workspaceId: string;
    kind: Kind;
    id: string;
    model: string;
  }>,
  disk: {} as Record<string, unknown>,
  verification: [] as Array<{
    workspaceId: string;
    ownerId?: string;
    check: string;
    ok: boolean;
    detail: string;
  }>,
};

function counts(ws: string, owner: string, kind: string): Counts {
  const w = (report.counts[ws] ??= {});
  const o = (w[owner] ??= {});
  o[kind] ??= zero();
  return o[kind];
}

const refuse = (i: Item) => report.refusals.push(i);
const adjust = (i: Item) => report.adjustments.push(i);
const notCarried = (i: Item) => report.notCarried.push(i);
const conflict = (i: Item) => report.conflicts.push(i);
const verify = (
  workspaceId: string,
  ownerId: string | undefined,
  check: string,
  ok: boolean,
  detail: string,
) => report.verification.push({ workspaceId, ...(ownerId ? { ownerId } : {}), check, ok, detail });
const tally = (bag: Record<string, number>, key: string, n = 1) => {
  bag[key] = (bag[key] ?? 0) + n;
};

// ── Filesystem helpers ────────────────────────────────────────────────────

const isDir = (p: string) => existsSync(p) && lstatSync(p).isDirectory();
const listDirs = (p: string) =>
  isDir(p)
    ? readdirSync(p)
        .filter((n) => isDir(join(p, n)))
        .sort()
    : [];

function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.import-${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  syncDir(dirname(path));
}

/** Parse a JSONL file: the parsed objects, and how many lines did not parse. */
function readJsonl(path: string): { rows: Record<string, unknown>[]; torn: number } {
  const rows: Record<string, unknown>[] = [];
  let torn = 0;
  if (!existsSync(path)) return { rows, torn };
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) rows.push(v);
      else torn++;
    } catch {
      torn++;
    }
  }
  return { rows, torn };
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Every file under `dir`, relative, with its size. */
function walk(dir: string, base = dir, out: Array<{ rel: string; size: number }> = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) walk(p, base, out);
    else if (st.isFile()) out.push({ rel: relative(base, p), size: st.size });
  }
  return out;
}

function copyTree(from: string, to: string, skip: (rel: string) => boolean): number {
  let n = 0;
  for (const { rel } of walk(from)) {
    if (skip(rel)) continue;
    const dest = join(to, rel);
    if (existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(from, rel), dest);
    n++;
  }
  return n;
}

// ── The source: one shape, refused otherwise ──────────────────────────────

const SRC_WS = join(SOURCE, "workspaces");
if (!isDir(SRC_WS)) {
  console.error(`refused: ${SRC_WS} is not a directory; --source must be a main work dir`);
  process.exit(2);
}

/**
 * Shapes earlier releases wrote, which this importer does not read: refusing them names the
 * workspace, so the tenant is brought to the latest `main` release first.
 */
function legacyShape(ws: string): string | null {
  const root = join(SRC_WS, ws);
  for (const area of ["conversations", "files", "tasks"]) {
    const dir = join(root, area);
    if (!isDir(dir)) continue;
    const loose = readdirSync(dir).filter((n) => !n.startsWith(".") && !isDir(join(dir, n)));
    if (loose.length > 0) {
      return `${area}/ holds files outside an owner partition (${loose.slice(0, 3).join(", ")}): written by a release before owner partitions`;
    }
  }
  const convDir = join(root, "conversations");
  for (const owner of listDirs(convDir)) {
    for (const name of readdirSync(join(convDir, owner))) {
      if (!name.endsWith(".jsonl")) continue;
      const first = readFileSync(join(convDir, owner, name), "utf-8").split("\n", 1)[0] ?? "";
      try {
        const h = JSON.parse(first) as Record<string, unknown>;
        if (
          typeof h.role === "string" ||
          (typeof h.ts === "string" && typeof h.type === "string")
        ) {
          return `conversations/${owner}/${name} starts with a message or event, not a header: a message-per-line release`;
        }
      } catch {
        /* judged per conversation */
      }
    }
  }
  if (existsSync(join(SOURCE, "plugin-data")) && SOURCE !== TARGET) {
    return null;
  }
  return null;
}

const workspaces = listDirs(SRC_WS).filter(
  (ws) => existsSync(join(SRC_WS, ws, "workspace.json")) && (!ONLY || ONLY.has(ws)),
);
const legacy = workspaces
  .map((ws) => [ws, legacyShape(ws)] as const)
  .filter(([, why]) => why !== null);
if (legacy.length > 0) {
  for (const [ws, why] of legacy) console.error(`refused: workspace ${ws}: ${why}`);
  console.error(
    "The source is not on the latest main release. Upgrade the tenant on main first; nothing was written.",
  );
  process.exit(3);
}

// ── Where this run writes ─────────────────────────────────────────────────

const WORK = APPLY
  ? TARGET
  : resolve(args.scratch ?? mkdtempSync(join(tmpdir(), "nb-import-dry-run-")));
report.writtenTo = WORK;
if (!APPLY && (WORK === SOURCE || WORK === TARGET)) {
  console.error("refused: a dry run's --scratch must be neither the source nor the target");
  process.exit(2);
}
mkdirSync(WORK, { recursive: true });

// ── The lock: no runtime on the target while this runs ───────────────────

const LOCK = join(WORK, "queue", "queue.lock");
let lockHeld = false;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function takeLock(): void {
  mkdirSync(dirname(LOCK), { recursive: true });
  if (existsSync(LOCK)) {
    let pid: number | null = null;
    try {
      pid = (JSON.parse(readFileSync(LOCK, "utf-8")) as { pid?: number }).pid ?? null;
    } catch {
      /* unreadable: treat as held */
    }
    const why =
      pid !== null && isAlive(pid)
        ? `process ${pid} holds ${LOCK}: a runtime is running on the target`
        : `${LOCK} exists (pid ${pid ?? "unknown"}, not alive here). A runtime in another pod or container may hold it`;
    console.error(
      `refused: ${why}. Stop the runtime (scale it to 0); delete the lock only once you know none runs.`,
    );
    process.exit(4);
  }
  writeFileSync(
    LOCK,
    `${JSON.stringify({ pid: process.pid, since: IMPORT_NOW, by: "import-main-data" })}\n`,
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  lockHeld = true;
}

function releaseLock(): void {
  if (!lockHeld) return;
  try {
    unlinkSync(LOCK);
  } catch {
    /* already gone */
  }
  lockHeld = false;
}

if (APPLY) takeLock();
process.on("exit", releaseLock);

// ── archived/: copied off before anything else ───────────────────────────

function copyArchive(): void {
  const from = join(SOURCE, "archived");
  if (!isDir(from)) {
    report.archive = { present: false };
    return;
  }
  const files = walk(from);
  const bytes = files.reduce((n, f) => n + f.size, 0);
  const dirs = listDirs(from);
  const dest = join(ARCHIVE_COPY, "archived");
  report.archive = {
    present: true,
    workspaces: dirs,
    files: files.length,
    bytes,
    destination: dest,
  };
  if (!APPLY) {
    report.archive.copied = false;
    report.archive.note = "dry run: not copied; apply copies it first and verifies every file";
    return;
  }
  mkdirSync(dest, { recursive: true });
  let copied = 0;
  for (const { rel, size } of files) {
    const to = join(dest, rel);
    if (
      existsSync(to) &&
      statSync(to).size === size &&
      sha256File(to) === sha256File(join(from, rel))
    ) {
      continue;
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(from, rel), to);
    copied++;
  }
  const bad = files.filter(
    ({ rel }) =>
      !existsSync(join(dest, rel)) || sha256File(join(dest, rel)) !== sha256File(join(from, rel)),
  );
  report.archive.copied = true;
  report.archive.newlyCopied = copied;
  if (bad.length > 0) {
    console.error(
      `refused: ${bad.length} archived file(s) did not verify in ${dest}; nothing imported`,
    );
    process.exit(5);
  }
  for (const ws of dirs) {
    notCarried({
      workspaceId: ws,
      kind: "archive",
      id: ws,
      reason: `deleted workspace: copied to ${join(dest, ws)}, not imported`,
    });
  }
}

copyArchive();

// ── The target's workspace records (a separate target, or a dry run) ─────

/** Paths under the source that are the plugins' to hold, or not records at all. */
function notMirrored(rel: string): boolean {
  const parts = rel.split("/");
  if (["archived", "plugin-data", "consent", "queue"].includes(parts[0] ?? "")) return true;
  if (parts[0] === "workspaces" && ["conversations", "files", "tasks"].includes(parts[2] ?? "")) {
    return true;
  }
  if (rel.endsWith(".pre-import")) return true;
  return false;
}

if (WORK !== SOURCE) {
  report.disk.mirroredRecords = copyTree(SOURCE, WORK, notMirrored);
}

// ── Plugins, started from their mcp.json ─────────────────────────────────

const resolved = checkConfiguredPlugins(undefined, { workDir: WORK });
if (!resolved) throw new Error("the default plugins did not resolve");

interface Plugin {
  client: Client;
  version: string;
  dataDir: string;
}

function contractVersion(contract: string): string {
  const b = resolved?.bindings.find((x) => x.contract === contract);
  if (!b) throw new Error(`no plugin binds ${contract}`);
  return b.hostVersion;
}

async function startPlugin(name: "conversations" | "files" | "tasks"): Promise<Plugin> {
  const plugin = resolved?.plugins.find((p) => p.name === name);
  const spec = plugin && Object.values(plugin.servers)[0]?.spec;
  if (!plugin || !spec || spec.type !== "stdio")
    throw new Error(`the ${name} plugin has no stdio server`);
  mkdirSync(plugin.dataDir, { recursive: true });
  const client = new Client({ name: "import-main-data", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: spec.command,
      args: spec.args,
      env: { ...getDefaultEnvironment(), ...spec.env },
      cwd: spec.cwd,
      stderr: "inherit",
    }),
  );
  return { client, version: contractVersion(`ai.nimblebrain.${name}`), dataDir: plugin.dataDir };
}

interface Ctx {
  principal: "host" | "person";
  workspaceId: string;
  ownerId?: string;
  now?: string;
}

type Answer =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; error: string };

async function call(
  p: Plugin,
  tool: string,
  input: Record<string, unknown>,
  ctx: Ctx,
): Promise<Answer> {
  try {
    const r = await p.client.callTool({
      name: tool,
      arguments: input,
      _meta: {
        "ai.nimblebrain/context": {
          now: new Date().toISOString(),
          ...ctx,
          contractVersion: p.version,
        },
      },
    });
    if (r.isError) {
      const text =
        (r.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === "text")
          ?.text ?? "";
      try {
        const e = JSON.parse(text) as { code?: string; error?: string };
        return { ok: false, code: e.code ?? "error", error: e.error ?? text };
      } catch {
        return { ok: false, code: "error", error: text };
      }
    }
    return { ok: true, data: (r.structuredContent ?? {}) as Record<string, unknown> };
  } catch (err) {
    const e = err as { code?: number; message?: string; data?: { code?: string } };
    return {
      ok: false,
      code: e.data?.code ?? `rpc_${e.code ?? "error"}`,
      error: e.message ?? String(err),
    };
  }
}

// ── Conversations ─────────────────────────────────────────────────────────

/** Kernel-owned types main stored unprefixed: their `next/engine` names. */
const KERNEL_RENAMES = new Set([
  "tool.progress",
  "execution.bound",
  "context.assembled",
  "connector.skill.injected",
  "skill.activated",
  "skill.not_delivered",
  "skill.suppression",
  "history.compacted",
]);
const CONV_ID = /^conv_[0-9a-f]{16}$/;
const BATCH_BYTES = 512 * 1024;

type Ev = Record<string, unknown> & { ts: string; type: string };

interface PlannedConversation {
  id: string;
  ownerId: string;
  createdAt: string;
  model: string;
  events: Ev[];
}

function planConversation(ws: string, owner: string, file: string): PlannedConversation | null {
  const id = file.replace(/\.jsonl$/, "");
  const lines = readFileSync(join(SRC_WS, ws, "conversations", owner, file), "utf-8").split("\n");
  const refused = (reason: string) => {
    refuse({ workspaceId: ws, ownerId: owner, kind: "conversation", id, reason });
    return null;
  };
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(lines[0] ?? "");
  } catch {
    return refused("line 1 is not a header (conversation_corrupted on main)");
  }
  if (typeof header.ts === "string" && typeof header.type === "string") {
    return refused("line 1 is an event, not a header (conversation_corrupted on main)");
  }
  if (header.id !== id)
    return refused(`header id ${JSON.stringify(header.id)} is not the file name`);
  if (header.ownerId !== owner)
    return refused(`header ownerId ${JSON.stringify(header.ownerId)} is not the directory`);
  if (!CONV_ID.test(id)) return refused("id breaks the grammar ^conv_[0-9a-f]{16}$");
  if (typeof header.model !== "string" || !header.model) {
    return refused("header has no model (conversation_corrupted missing_model on main)");
  }
  const created = new Date(String(header.createdAt));
  if (Number.isNaN(created.getTime())) return refused("header createdAt is not an instant");
  const createdAt = created.toISOString();

  const events: Ev[] = [{ ts: createdAt, type: MODEL_BOUND, model: header.model }];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      tally(report.eventsDropped, "(torn line)");
      continue;
    }
    if (!e || typeof e !== "object" || typeof e.ts !== "string" || typeof e.type !== "string") {
      tally(report.eventsDropped, "(no ts or type)");
      continue;
    }
    let type = e.type;
    if (KERNEL_RENAMES.has(type)) {
      type = `ai.nimblebrain.${type}`;
      tally(report.eventRenames, `${e.type} -> ${type}`);
    } else if (type.startsWith("ai.nimblebrain.")) {
      return refused(
        `event type ${type} is next/engine's, not main's: the source is not a main work dir`,
      );
    }
    if (!isStorableEventType(type)) {
      tally(report.eventsDropped, type);
      continue;
    }
    const ev = { ...e, type } as Ev;
    if (type === "run.done" && !(typeof ev.stopReason === "string" && ev.stopReason)) {
      ev.stopReason = "complete";
      tally(report.eventRenames, "run.done stopReason (absent) -> complete");
    }
    events.push(ev);
  }

  // A trailing run left open (no run.done/run.error, no later turn): closed as interrupted.
  let lastStart = -1;
  for (let i = events.length - 1; i >= 1; i--) {
    if (events[i]?.type === "run.start") {
      lastStart = i;
      break;
    }
  }
  if (lastStart > 0) {
    const runId = events[lastStart]?.runId;
    const after = events.slice(lastStart + 1);
    const ended = after.some(
      (e) => (e.type === "run.done" || e.type === "run.error") && e.runId === runId,
    );
    const laterTurn = after.some((e) => e.type === "user.message");
    if (!ended && !laterTurn && typeof runId === "string") {
      const ts = events[events.length - 1]?.ts as string;
      events.push({ ts, type: "run.done", runId, stopReason: "interrupted", totalMs: 0 });
      adjust({
        workspaceId: ws,
        ownerId: owner,
        kind: "conversation",
        id,
        reason: `run ${runId} had no end: closed as interrupted at ${ts}`,
      });
    }
  }
  if (header.metadata !== undefined) tally(report.eventsDropped, "(header metadata)");
  if (ALLOWED_MODELS && !ALLOWED_MODELS.has(header.model)) {
    report.modelsOutsideAllowlist.push({
      workspaceId: ws,
      kind: "conversation",
      id,
      model: header.model,
    });
  }
  return { id, ownerId: owner, createdAt, model: header.model, events };
}

function batches(events: Ev[]): Ev[][] {
  const out: Ev[][] = [];
  let cur: Ev[] = [];
  let bytes = 0;
  for (const e of events) {
    const n = Buffer.byteLength(JSON.stringify(e));
    if (cur.length > 0 && bytes + n > BATCH_BYTES) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(e);
    bytes += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

async function lastSeqOf(
  p: Plugin,
  ctx: Ctx,
  id: string,
): Promise<{ lastSeq: number; first?: Ev } | null> {
  const r = await call(p, "events", { id, limit: 1 }, ctx);
  if (!r.ok) return null;
  const first = (r.data.events as Array<{ event: Ev }>)[0]?.event;
  return { lastSeq: Number(r.data.lastSeq), ...(first ? { first } : {}) };
}

async function importConversations(p: Plugin, ws: string): Promise<void> {
  const root = join(SRC_WS, ws, "conversations");
  const seen = new Map<string, string>();
  for (const owner of listDirs(root)) {
    const c = counts(ws, owner, "conversations");
    const files = readdirSync(join(root, owner))
      .filter((n) => n.endsWith(".jsonl"))
      .sort();
    for (const file of files) {
      c.source++;
      const plan = planConversation(ws, owner, file);
      if (!plan) {
        c.refused++;
        continue;
      }
      const other = seen.get(plan.id);
      if (other !== undefined) {
        refuse({
          workspaceId: ws,
          ownerId: owner,
          kind: "conversation",
          id: plan.id,
          reason: `id also held by owner ${other}`,
        });
        c.refused++;
        continue;
      }
      seen.set(plan.id, owner);
      const groups = batches(plan.events);
      const host: Ctx = { principal: "host", workspaceId: ws, ownerId: owner };
      const created = await call(
        p,
        "create",
        { id: plan.id, events: groups[0] ?? [] },
        { ...host, now: plan.createdAt },
      );
      let lastSeq: number;
      let fresh = true;
      if (created.ok) {
        lastSeq = Number(created.data.lastSeq);
      } else if (created.code === "conversation_exists") {
        fresh = false;
        const at = await lastSeqOf(p, host, plan.id);
        if (!at) {
          conflict({
            workspaceId: ws,
            ownerId: owner,
            kind: "conversation",
            id: plan.id,
            reason: "id already stored for another owner in the target",
          });
          c.refused++;
          continue;
        }
        if (at.first?.type !== MODEL_BOUND || at.first.model !== plan.model) {
          conflict({
            workspaceId: ws,
            ownerId: owner,
            kind: "conversation",
            id: plan.id,
            reason:
              "stored conversation was not written by this import (seq 1 is not its model binding)",
          });
          c.refused++;
          continue;
        }
        if (at.lastSeq > plan.events.length) {
          conflict({
            workspaceId: ws,
            ownerId: owner,
            kind: "conversation",
            id: plan.id,
            reason: `stored has ${at.lastSeq} events, the import ${plan.events.length}: written to since; left as stored`,
          });
          c.alreadyPresent++;
          continue;
        }
        lastSeq = at.lastSeq;
      } else {
        refuse({
          workspaceId: ws,
          ownerId: owner,
          kind: "conversation",
          id: plan.id,
          reason: `create: ${created.code}: ${created.error}`,
        });
        c.refused++;
        continue;
      }
      // Append what is not stored yet, each batch landing only after the seq it read.
      let failed = false;
      for (const group of batches(plan.events.slice(lastSeq))) {
        const r = await call(
          p,
          "append_events",
          { id: plan.id, events: group, expectedSeq: lastSeq },
          host,
        );
        if (!r.ok) {
          refuse({
            workspaceId: ws,
            ownerId: owner,
            kind: "conversation",
            id: plan.id,
            reason: `append_events at seq ${lastSeq}: ${r.code}: ${r.error} (re-run to finish)`,
          });
          failed = true;
          break;
        }
        lastSeq = Number(r.data.lastSeq);
      }
      if (failed) {
        c.refused++;
        continue;
      }
      if (fresh || lastSeq !== plan.events.length) c.imported++;
      else c.alreadyPresent++;
      report.idMap.conversations.push({ workspaceId: ws, ownerId: owner, id: plan.id });
    }
  }
}

async function verifyConversations(p: Plugin, ws: string): Promise<void> {
  for (const [owner, kinds] of Object.entries(report.counts[ws] ?? {})) {
    const c = kinds.conversations;
    if (!c) continue;
    const want = report.idMap.conversations
      .filter((x) => x.workspaceId === ws && x.ownerId === owner)
      .map((x) => x.id);
    const got = new Set<string>();
    let cursor: string | undefined;
    do {
      const r = await call(
        p,
        "list",
        { limit: 200, sortBy: "created", ...(cursor ? { cursor } : {}) },
        { principal: "person", workspaceId: ws, ownerId: owner },
      );
      if (!r.ok) {
        verify(ws, owner, "conversations list", false, `${r.code}: ${r.error}`);
        return;
      }
      for (const row of r.data.conversations as Array<{ id: string }>) got.add(row.id);
      cursor = (r.data.nextCursor as string | null) ?? undefined;
    } while (cursor);
    const missing = want.filter((id) => !got.has(id));
    verify(
      ws,
      owner,
      "conversations list",
      missing.length === 0,
      `${got.size} listed, ${want.length} imported${missing.length ? `, missing ${missing.join(",")}` : ""}`,
    );
  }
}

// ── Files ─────────────────────────────────────────────────────────────────

const ID_GRAMMAR = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_DEPTH = 32;

/** main's `resolveMimeType`: a generic binary type takes the extension's, as main served it. */
const EXTENSION_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  jsonl: "text/plain",
  ndjson: "text/plain",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  typ: "text/plain",
  py: "text/plain",
  rb: "text/plain",
  go: "text/plain",
  rs: "text/plain",
  java: "text/plain",
  c: "text/plain",
  h: "text/plain",
  cpp: "text/plain",
  cc: "text/plain",
  hpp: "text/plain",
  cs: "text/plain",
  php: "text/plain",
  swift: "text/plain",
  kt: "text/plain",
  scala: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  sql: "text/plain",
  js: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  ts: "text/plain",
  tsx: "text/plain",
  jsx: "text/plain",
  css: "text/plain",
  scss: "text/plain",
  sass: "text/plain",
  less: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  env: "text/plain",
  properties: "text/plain",
  tex: "text/plain",
  rst: "text/plain",
  adoc: "text/plain",
  org: "text/plain",
};

function mainMime(filename: string, stored: unknown): string {
  const raw = typeof stored === "string" ? stored : "";
  const bare = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (bare && bare !== "application/octet-stream") return raw.trim();
  const dot = filename.lastIndexOf(".");
  const ext = dot < 0 || dot === filename.length - 1 ? "" : filename.slice(dot + 1).toLowerCase();
  return EXTENSION_MIME[ext] ?? "application/octet-stream";
}

const hasControl = (s: string) =>
  [...s].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || c === 0x7f;
  });

function cleanFilename(name: string): { name: string; changed: boolean } {
  let out = [...name]
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c >= 0x20 && c !== 0x7f;
    })
    .join("");
  const points = [...out];
  if (points.length > 255) {
    const dot = out.lastIndexOf(".");
    const ext = dot > 0 ? [...out.slice(dot)] : [];
    out = [
      ...points.slice(0, 255 - (ext.length <= 16 ? ext.length : 0)),
      ...(ext.length <= 16 ? ext : []),
    ].join("");
  }
  if (!out.trim()) out = "unnamed";
  return { name: out, changed: out !== name };
}

interface FileRow {
  id: string;
  ownerId: string;
  filename: string;
  mimeType: string;
  size: number;
  tags: string[];
  source: string;
  conversationId: string | null;
  runId: string | null;
  createdAt: string;
  description: string | null;
  folderId: string | null;
}

interface FolderRow {
  id: string;
  ownerId: string;
  name: string;
  parentId: string | null;
  createdAt: string;
}

interface WorkspaceState {
  files: Record<string, FileRow>;
  folders: Record<string, FolderRow>;
  completed: Record<string, unknown>;
}

function planFolders(ws: string, owner: string, dir: string): Map<string, FolderRow> {
  const { rows, torn } = readJsonl(join(dir, "folders.jsonl"));
  if (torn) tally(report.eventsDropped, "(torn folders.jsonl line)", torn);
  const latest = new Map<string, Record<string, unknown>>();
  for (const r of rows) if (typeof r.id === "string") latest.set(r.id, r);
  const out = new Map<string, FolderRow>();
  const c = counts(ws, owner, "folders");
  for (const [id, r] of latest) {
    if (r.deleted) continue;
    c.source++;
    if (!ID_GRAMMAR.test(id)) {
      refuse({
        workspaceId: ws,
        ownerId: owner,
        kind: "folder",
        id,
        reason: "id breaks the grammar",
      });
      c.refused++;
      continue;
    }
    let name = typeof r.name === "string" ? r.name.trim() : "";
    const bad =
      !name ||
      name === "." ||
      name === ".." ||
      /[/\\]/.test(name) ||
      hasControl(name) ||
      [...name].length > 255;
    if (bad) {
      const fixed = [...name.replace(/[/\\]/g, "-")]
        .filter((ch) => (ch.codePointAt(0) ?? 0) >= 0x20 && ch !== "\x7f")
        .slice(0, 255)
        .join("")
        .trim();
      const next = fixed && fixed !== "." && fixed !== ".." ? fixed : "Untitled folder";
      adjust({
        workspaceId: ws,
        ownerId: owner,
        kind: "folder",
        id,
        reason: `name ${JSON.stringify(r.name)} renamed ${JSON.stringify(next)} (folder name rule)`,
      });
      name = next;
    }
    const created = new Date(String(r.createdAt));
    out.set(id, {
      id,
      ownerId: owner,
      name,
      parentId: typeof r.parentId === "string" ? r.parentId : null,
      createdAt: Number.isNaN(created.getTime()) ? IMPORT_NOW : created.toISOString(),
    });
  }
  // Parents that are gone, cycles, depth past 32, sibling names that collide.
  for (const f of out.values()) {
    if (f.parentId !== null && !out.has(f.parentId)) {
      adjust({
        workspaceId: ws,
        ownerId: owner,
        kind: "folder",
        id: f.id,
        reason: `parent ${f.parentId} does not exist: moved to the top level`,
      });
      f.parentId = null;
    }
  }
  const depth = (f: FolderRow): number[] | null => {
    const chain: string[] = [];
    let cur: FolderRow | undefined = f;
    while (cur) {
      if (chain.includes(cur.id)) return null;
      chain.push(cur.id);
      cur = cur.parentId ? out.get(cur.parentId) : undefined;
    }
    return chain.map((_, i) => i);
  };
  for (const f of out.values()) {
    const d = depth(f);
    if (d === null) {
      adjust({
        workspaceId: ws,
        ownerId: owner,
        kind: "folder",
        id: f.id,
        reason: "parent chain is a cycle: moved to the top level",
      });
      f.parentId = null;
    }
  }
  const levelOf = (f: FolderRow): number => {
    let n = 1;
    let cur = f.parentId ? out.get(f.parentId) : undefined;
    while (cur) {
      n++;
      cur = cur.parentId ? out.get(cur.parentId) : undefined;
    }
    return n;
  };
  for (const f of [...out.values()].sort((a, b) => levelOf(a) - levelOf(b))) {
    if (levelOf(f) <= MAX_DEPTH) continue;
    let anc = f.parentId ? out.get(f.parentId) : undefined;
    while (anc && levelOf(anc) >= MAX_DEPTH) anc = anc.parentId ? out.get(anc.parentId) : undefined;
    adjust({
      workspaceId: ws,
      ownerId: owner,
      kind: "folder",
      id: f.id,
      reason: `deeper than ${MAX_DEPTH}: lifted under ${anc?.id ?? "the top level"}`,
    });
    f.parentId = anc?.id ?? null;
  }
  const byParent = new Map<string, FolderRow[]>();
  for (const f of [...out.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )) {
    const key = f.parentId ?? "";
    const siblings = byParent.get(key) ?? [];
    const taken = new Set(siblings.map((s) => s.name.toLowerCase()));
    if (taken.has(f.name.toLowerCase())) {
      let n = 2;
      while (taken.has(`${f.name} (${n})`.toLowerCase())) n++;
      adjust({
        workspaceId: ws,
        ownerId: owner,
        kind: "folder",
        id: f.id,
        reason: `name ${JSON.stringify(f.name)} taken by a sibling: renamed ${JSON.stringify(`${f.name} (${n})`)}`,
      });
      f.name = `${f.name} (${n})`;
    }
    siblings.push(f);
    byParent.set(key, siblings);
  }
  return out;
}

interface PlannedFile {
  row: FileRow;
  body: string;
}

function planFiles(
  ws: string,
  owner: string,
): { files: PlannedFile[]; folders: Map<string, FolderRow> } {
  const dir = join(SRC_WS, ws, "files", owner);
  const folders = planFolders(ws, owner, dir);
  const { rows, torn } = readJsonl(join(dir, "registry.jsonl"));
  if (torn) tally(report.eventsDropped, "(torn registry.jsonl line)", torn);
  const latest = new Map<string, Record<string, unknown>>();
  for (const r of rows) if (typeof r.id === "string") latest.set(r.id, r);
  const disk = new Map<string, string>();
  let sidecars = 0;
  for (const name of readdirSync(dir)) {
    if (name === "registry.jsonl" || name === "folders.jsonl") continue;
    if (name.endsWith(".extracted.json")) {
      sidecars++;
      continue;
    }
    const m = /^([a-z0-9][a-z0-9_-]{0,63}?)_/.exec(name);
    if (m?.[1] && latest.has(m[1])) disk.set(m[1], name);
    else if (lstatSync(join(dir, name)).isFile()) {
      const hit = [...latest.keys()].find((id) => name.startsWith(`${id}_`));
      if (hit) disk.set(hit, name);
      else
        notCarried({
          workspaceId: ws,
          ownerId: owner,
          kind: "file",
          id: name,
          reason: "byte file with no registry row (orphan)",
        });
    }
  }
  if (sidecars) tally(report.eventsDropped, "(extracted-text sidecar)", sidecars);
  const c = counts(ws, owner, "files");
  const out: PlannedFile[] = [];
  let ownerBytes = 0;
  for (const [id, r] of latest) {
    if (r.deleted) {
      tally(report.eventsDropped, "(tombstoned file)");
      const name = disk.get(id);
      if (name)
        notCarried({
          workspaceId: ws,
          ownerId: owner,
          kind: "file",
          id,
          reason: "deleted on main; bytes left on disk",
        });
      continue;
    }
    c.source++;
    const no = (reason: string) => {
      refuse({
        workspaceId: ws,
        ownerId: owner,
        kind: "file",
        id,
        name: String(r.filename ?? ""),
        reason,
      });
      c.refused++;
    };
    if (!ID_GRAMMAR.test(id)) {
      no("id breaks the grammar ^[a-z0-9][a-z0-9_-]{0,63}$");
      continue;
    }
    const diskName = disk.get(id);
    if (!diskName) {
      no("body missing on disk");
      continue;
    }
    const body = join(dir, diskName);
    const size = statSync(body).size;
    const say = (reason: string) =>
      adjust({ workspaceId: ws, ownerId: owner, kind: "file", id, reason });
    const rawName = typeof r.filename === "string" ? r.filename : diskName.slice(id.length + 1);
    const fn = cleanFilename(rawName);
    if (fn.changed)
      say(
        `filename ${JSON.stringify(rawName)} -> ${JSON.stringify(fn.name)} (1-255 code points, no control characters)`,
      );
    const mimeType = mainMime(fn.name, r.mimeType);
    if (mimeType !== r.mimeType)
      say(`type ${JSON.stringify(r.mimeType)} recorded as ${mimeType}, as main served it`);
    if (!isAllowed(mimeType))
      say(
        `type ${mimeType} is refused for new uploads on next/engine; imported anyway (kept, servable)`,
      );
    if (typeof r.size === "number" && r.size !== size)
      say(`registry size ${r.size} differs from the body's ${size}; recorded ${size}`);
    if (size > MAX_FILE)
      say(`body ${size} bytes is over the per-file max ${MAX_FILE}; imported anyway`);
    let tags = Array.isArray(r.tags)
      ? r.tags.filter((t): t is string => typeof t === "string")
      : [];
    const long = tags.filter((t) => [...t].length > 64);
    if (long.length) {
      say(
        `dropped ${long.length} tag(s) over 64 characters: ${long.map((t) => JSON.stringify(t)).join(", ")}`,
      );
      tags = tags.filter((t) => [...t].length <= 64);
    }
    if (tags.length > 50) {
      say(`dropped ${tags.length - 50} tag(s) past the 50th: ${tags.slice(50).join(", ")}`);
      tags = tags.slice(0, 50);
    }
    let description = typeof r.description === "string" ? r.description : null;
    if (description && [...description].length > 2000) {
      say(`description truncated from ${[...description].length} to 2000 characters`);
      description = [...description].slice(0, 2000).join("");
    }
    let folderId: string | null = typeof r.folderId === "string" ? r.folderId : null;
    if (folderId === "root") folderId = null;
    if (folderId !== null && !folders.has(folderId)) {
      say(`folder ${folderId} does not exist: moved to the top level`);
      folderId = null;
    }
    let runId: string | null = typeof r.runId === "string" ? r.runId : null;
    if (runId !== null) {
      say(`runId ${runId} blanked: run history is not carried`);
      runId = null;
    }
    let conversationId = typeof r.conversationId === "string" ? r.conversationId : null;
    if (conversationId !== null && !CONV_ID.test(conversationId)) {
      say(
        `conversationId ${JSON.stringify(conversationId)} is not a conversation id (main's first-turn placeholder): blanked`,
      );
      conversationId = null;
    }
    const created = new Date(String(r.createdAt));
    out.push({
      body,
      row: {
        id,
        ownerId: owner,
        filename: fn.name,
        mimeType,
        size,
        tags,
        source: typeof r.source === "string" ? r.source : "manual",
        conversationId,
        runId,
        createdAt: Number.isNaN(created.getTime()) ? IMPORT_NOW : created.toISOString(),
        description,
        folderId,
      },
    });
    ownerBytes += size;
  }
  if (QUOTA !== null && ownerBytes > QUOTA)
    report.overQuota.push({ workspaceId: ws, ownerId: owner, bytes: ownerBytes });
  return { files: out, folders };
}

/**
 * Write the workspace's `state.json` once, whole and atomic, bodies linked first. Rows already
 * stored are kept as stored, so a re-run adds only what is missing.
 */
function writeFiles(ws: string, dataDir: string): void {
  const root = join(SRC_WS, ws, "files");
  const owners = listDirs(root);
  if (owners.length === 0) return;
  const wsDir = join(dataDir, "workspaces", ws);
  const statePath = join(wsDir, "state.json");
  const state: WorkspaceState = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf-8")) as WorkspaceState)
    : { files: {}, folders: {}, completed: {} };
  const bodies = join(wsDir, "bodies");
  mkdirSync(bodies, { recursive: true });
  let unlinked = 0;
  let copied = 0;
  const owned = new Map<string, string>();
  for (const owner of owners) {
    const { files, folders } = planFiles(ws, owner);
    const c = counts(ws, owner, "files");
    for (const f of folders.values()) {
      const have = state.folders[f.id];
      if (have && have.ownerId !== owner) {
        conflict({
          workspaceId: ws,
          ownerId: owner,
          kind: "folder",
          id: f.id,
          reason: `id held by owner ${have.ownerId}`,
        });
        continue;
      }
      const fc = counts(ws, owner, "folders");
      if (have) fc.alreadyPresent++;
      else {
        state.folders[f.id] = f;
        fc.imported++;
      }
      report.idMap.folders.push({ workspaceId: ws, ownerId: owner, id: f.id });
    }
    for (const { row, body } of files) {
      const prior = owned.get(row.id);
      if (prior) {
        refuse({
          workspaceId: ws,
          ownerId: owner,
          kind: "file",
          id: row.id,
          reason: `id also held by owner ${prior}`,
        });
        c.refused++;
        continue;
      }
      owned.set(row.id, owner);
      const have = state.files[row.id];
      if (have && have.ownerId !== owner) {
        conflict({
          workspaceId: ws,
          ownerId: owner,
          kind: "file",
          id: row.id,
          reason: `id held by owner ${have.ownerId} in the target`,
        });
        c.refused++;
        continue;
      }
      const dest = join(bodies, row.id);
      if (!existsSync(dest)) {
        try {
          linkSync(body, dest);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
          if (APPLY) {
            copyFileSync(body, dest);
            copied++;
          } else {
            unlinked++;
          }
        }
      } else if (statSync(dest).size !== row.size) {
        conflict({
          workspaceId: ws,
          ownerId: owner,
          kind: "file",
          id: row.id,
          reason: "a different body is stored under this id; left as stored",
        });
      }
      if (have) c.alreadyPresent++;
      else {
        state.files[row.id] = row;
        c.imported++;
      }
      report.idMap.files.push({ workspaceId: ws, ownerId: owner, id: row.id });
    }
  }
  syncDir(bodies);
  atomicWrite(statePath, JSON.stringify(state));
  if (unlinked) {
    report.disk[`bodiesNotLinked:${ws}`] =
      `${unlinked} (dry-run scratch is on another filesystem: bodies are not checked)`;
  }
  if (copied) report.disk[`bodiesCopied:${ws}`] = copied;
}

async function verifyFiles(p: Plugin, ws: string): Promise<void> {
  const mine = report.idMap.files.filter((x) => x.workspaceId === ws);
  const owners = [...new Set(mine.map((x) => x.ownerId))];
  for (const owner of owners) {
    const want = mine.filter((x) => x.ownerId === owner).map((x) => x.id);
    const got = new Set<string>();
    let cursor: string | undefined;
    do {
      const r = await call(
        p,
        "list",
        { limit: 200, ...(cursor ? { cursor } : {}) },
        { principal: "person", workspaceId: ws, ownerId: owner },
      );
      if (!r.ok) {
        verify(ws, owner, "files list", false, `${r.code}: ${r.error}`);
        break;
      }
      for (const row of r.data.files as Array<{ id: string }>) got.add(row.id);
      cursor = (r.data.nextCursor as string | null) ?? undefined;
    } while (cursor);
    const missing = want.filter((id) => !got.has(id));
    verify(
      ws,
      owner,
      "files list",
      missing.length === 0,
      `${got.size} listed, ${want.length} imported${missing.length ? `, missing ${missing.join(",")}` : ""}`,
    );

    // Every body downloads through the plugin with the source's bytes.
    let same = 0;
    const differ: string[] = [];
    for (let i = 0; i < want.length; i += 100) {
      const ids = want.slice(i, i + 100);
      const r = await call(
        p,
        "resolve",
        { uris: ids.map((id) => `files://${id}`) },
        { principal: "host", workspaceId: ws, ownerId: owner },
      );
      if (!r.ok) {
        verify(ws, owner, "files resolve", false, `${r.code}: ${r.error}`);
        break;
      }
      for (const entry of r.data.files as Array<{
        uri: string;
        found: boolean;
        download?: { url: string } | string;
      }>) {
        const id = entry.uri.slice("files://".length);
        const src = sourceBody(ws, owner, id);
        if (!entry.found || !src) {
          differ.push(`${id} (not found)`);
          continue;
        }
        if (!existsSync(join(p.dataDir, "workspaces", ws, "bodies", id))) continue;
        const url = typeof entry.download === "string" ? entry.download : entry.download?.url;
        const res = url ? await fetch(url) : null;
        const bytes = res?.ok ? Buffer.from(await res.arrayBuffer()) : null;
        if (bytes && createHash("sha256").update(bytes).digest("hex") === sha256File(src)) same++;
        else differ.push(id);
      }
    }
    verify(
      ws,
      owner,
      "files download = source bytes",
      differ.length === 0,
      `${same} identical${differ.length ? `, differ: ${differ.join(",")}` : ""}`,
    );
  }
}

function sourceBody(ws: string, owner: string, id: string): string | null {
  const dir = join(SRC_WS, ws, "files", owner);
  const name = readdirSync(dir).find((n) => n.startsWith(`${id}_`));
  return name ? join(dir, name) : null;
}

// ── Tasks and run consent ─────────────────────────────────────────────────

const TASKS_CONTRACT = "ai.nimblebrain.tasks";

interface PlannedTask {
  oldId: string;
  name: string;
  manifest: Record<string, unknown>;
  body: string;
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function planTask(ws: string, owner: string, file: string): PlannedTask | null {
  const oldId = file.replace(/\.json$/, "");
  const c = counts(ws, owner, "tasks");
  let t: Record<string, unknown>;
  try {
    t = JSON.parse(readFileSync(join(SRC_WS, ws, "tasks", owner, file), "utf-8"));
  } catch {
    c.source++;
    c.refused++;
    refuse({
      workspaceId: ws,
      ownerId: owner,
      kind: "task",
      id: oldId,
      reason: "definition is not JSON",
    });
    return null;
  }
  c.source++;
  const name = typeof t.name === "string" ? t.name : "";
  const no = (reason: string) => {
    c.refused++;
    refuse({ workspaceId: ws, ownerId: owner, kind: "task", id: oldId, name, reason });
    return null;
  };
  const skip = (reason: string) => {
    c.notCarried++;
    notCarried({ workspaceId: ws, ownerId: owner, kind: "task", id: oldId, name, reason });
    return null;
  };
  const say = (reason: string) =>
    adjust({ workspaceId: ws, ownerId: owner, kind: "task", id: oldId, name, reason });
  if (typeof t.prompt !== "string" || typeof t.enabled !== "boolean" || !name) {
    return no("not main's task shape (no name, prompt or enabled)");
  }
  if (t.kind === "oneoff") return skip("one-off task: not carried");
  if ([...name].length > 200) return no(`name is ${[...name].length} characters; the limit is 200`);
  if (typeof t.description === "string" && [...t.description].length > 2000) {
    return no(`description is ${[...t.description].length} characters; the limit is 2000`);
  }
  if (Buffer.byteLength(t.prompt) > 65_536 && [...t.prompt].length > 65_536) {
    return no(`prompt is ${[...t.prompt].length} characters; the limit is 65,536`);
  }
  const skills = Array.isArray(t.skills) ? (t.skills as string[]) : [];
  if (skills.length > 5)
    return no(`${skills.length} skills; the limit is 5 (${skills.join(", ")})`);
  let allowedTools = Array.isArray(t.allowedTools) ? (t.allowedTools as string[]) : [];
  if (allowedTools.length === 0) allowedTools = ["*"];
  if (allowedTools.length > 100)
    return no(`${allowedTools.length} allowed tools; the limit is 100`);
  if (allowedTools.some((g) => typeof g !== "string" || !g || [...g].length > 256)) {
    return no("an allowed tool glob is empty or over 256 characters");
  }

  const manifest: Record<string, unknown> = { name, allowedTools, enabled: t.enabled };
  if (typeof t.description === "string" && t.description) manifest.description = t.description;
  if (skills.length > 0) manifest.skills = skills;

  const s = t.schedule as Record<string, unknown> | undefined;
  if (s) {
    if (s.type === "cron") {
      let tz = typeof s.timezone === "string" && s.timezone ? s.timezone : "";
      if (!tz) {
        tz = DEFAULT_TZ;
        say(`cron "${s.expression}" named no timezone: pinned to main's default ${tz}`);
      }
      if (!validTimezone(tz)) return no(`unknown timezone ${tz}`);
      manifest.schedule = { cron: s.expression, timezone: tz };
    } else if (s.type === "interval") {
      let ms = Number(s.intervalMs);
      if (!Number.isInteger(ms) || ms <= 0)
        return no(`interval ${s.intervalMs} is not a positive whole number of ms`);
      if (ms < 60_000) {
        say(`interval ${ms} ms is under the 60,000 ms minimum: raised to 60,000 ms`);
        ms = 60_000;
      }
      manifest.schedule = { intervalMs: ms };
    } else if (s.type === "event") {
      manifest.schedule = {
        match: s.match ?? {},
        ...(s.debounceMs !== undefined ? { debounceMs: s.debounceMs } : {}),
        ...(s.maxFiresPerHour !== undefined ? { maxFiresPerHour: s.maxFiresPerHour } : {}),
      };
    } else if (s.type === "once") {
      const done = t.onceDone as { at?: string; outcome?: string } | undefined;
      if (done) return skip(`once already settled (${done.outcome} at ${done.at}): not carried`);
      const at = new Date(String(s.at));
      if (Number.isNaN(at.getTime())) return no(`once at ${s.at} is not an instant`);
      if (at.getTime() <= Date.parse(IMPORT_NOW))
        return skip(`once at ${s.at} has passed without running: not carried`);
      manifest.schedule = { at: at.toISOString() };
    } else {
      return no(`unknown schedule type ${JSON.stringify(s.type)}`);
    }
  }
  for (const key of [
    "model",
    "thinkingEffort",
    "maxIterations",
    "maxInputTokens",
    "maxRunDurationMs",
    "tokenBudget",
    "inputSchema",
    "outputSchema",
  ]) {
    if (t[key] !== undefined && t[key] !== null) manifest[key] = t[key];
  }
  if (typeof manifest.model === "string" && ALLOWED_MODELS && !ALLOWED_MODELS.has(manifest.model)) {
    report.modelsOutsideAllowlist.push({
      workspaceId: ws,
      kind: "task",
      id: oldId,
      model: manifest.model,
    });
  }
  const dropped = ["criteria", "judge", "confidenceThreshold", "onPoorResult"].filter(
    (k) => t[k] !== undefined,
  );
  if (dropped.length) say(`dropped ${dropped.join(", ")} (judging is gone on next/engine)`);
  if (t.disabledReason) say(`disabled reason not carried: ${JSON.stringify(t.disabledReason)}`);
  return { oldId, name, manifest, body: t.prompt };
}

async function existingTasks(p: Plugin, ctx: Ctx): Promise<Map<string, string>> {
  const byName = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const r = await call(
      p,
      "list",
      { limit: 500, kind: "saved", ...(cursor ? { cursor } : {}) },
      ctx,
    );
    if (!r.ok) throw new Error(`tasks list: ${r.code}: ${r.error}`);
    for (const t of r.data.tasks as Array<{ id: string; name: string }>) byName.set(t.name, t.id);
    cursor = (r.data.nextCursor as string | null) ?? undefined;
  } while (cursor);
  return byName;
}

async function importTasks(p: Plugin, consents: RunConsents, ws: string): Promise<void> {
  const root = join(SRC_WS, ws, "tasks");
  for (const owner of listDirs(root)) {
    const files = readdirSync(join(root, owner))
      .filter((n) => n.endsWith(".json") && lstatSync(join(root, owner, n)).isFile())
      .sort();
    const runs = isDir(join(root, owner, "runs")) ? listDirs(join(root, owner, "runs")).length : 0;
    const tickets = isDir(join(root, owner, "run-tickets"))
      ? readdirSync(join(root, owner, "run-tickets")).length
      : 0;
    const batchFiles = isDir(join(root, owner, "batches"))
      ? readdirSync(join(root, owner, "batches")).filter((n) => n.endsWith(".json")).length
      : 0;
    if (runs || tickets || batchFiles) {
      notCarried({
        workspaceId: ws,
        ownerId: owner,
        kind: "task",
        id: "(run history)",
        reason: `run history of ${runs} task(s), ${tickets} queued run ticket(s), ${batchFiles} batch(es): not carried`,
      });
    }
    const ctx: Ctx = { principal: "person", workspaceId: ws, ownerId: owner, now: IMPORT_NOW };
    const have = await existingTasks(p, ctx);
    const c = counts(ws, owner, "tasks");
    const names = new Set<string>();
    for (const file of files) {
      const plan = planTask(ws, owner, file);
      if (!plan) continue;
      if (names.has(plan.name)) {
        c.refused++;
        refuse({
          workspaceId: ws,
          ownerId: owner,
          kind: "task",
          id: plan.oldId,
          name: plan.name,
          reason: "another of the owner's tasks has the same name",
        });
        continue;
      }
      names.add(plan.name);
      let id = have.get(plan.name);
      if (id) c.alreadyPresent++;
      else {
        const r = await call(p, "create", { manifest: plan.manifest, body: plan.body }, ctx);
        if (!r.ok) {
          c.refused++;
          refuse({
            workspaceId: ws,
            ownerId: owner,
            kind: "task",
            id: plan.oldId,
            name: plan.name,
            reason: `create: ${r.code}: ${r.error}`,
          });
          continue;
        }
        id = (r.data.task as { id: string }).id;
        c.imported++;
      }
      const key = { contract: TASKS_CONTRACT, workspaceId: ws, ownerId: owner, subject: id };
      const tools = plan.manifest.allowedTools as string[];
      await consents.put(key, { tools });
      const back = await consents.get(key);
      verify(
        ws,
        owner,
        `run consent ${id}`,
        JSON.stringify(back?.tools) === JSON.stringify(tools),
        JSON.stringify(back),
      );
      report.idMap.tasks.push({
        workspaceId: ws,
        ownerId: owner,
        from: plan.oldId,
        to: id,
        name: plan.name,
      });
    }
    const listed = await existingTasks(p, ctx);
    const mapped = report.idMap.tasks.filter((x) => x.workspaceId === ws && x.ownerId === owner);
    const missing = mapped.filter((m) => listed.get(m.name) !== m.to);
    verify(
      ws,
      owner,
      "tasks list",
      missing.length === 0,
      `${listed.size} listed, ${mapped.length} imported${missing.length ? `, missing ${missing.map((m) => m.name).join(",")}` : ""}`,
    );
  }
}

// ── Notification routes ───────────────────────────────────────────────────

function rewriteRoutes(ws: string): void {
  const path = join(WORK, "workspaces", ws, "workspace.json");
  if (!existsSync(path)) return;
  const backup = `${path}.pre-import`;
  const original = existsSync(backup) ? readFileSync(backup, "utf-8") : readFileSync(path, "utf-8");
  const record = JSON.parse(original) as {
    notifications?: { routes?: Array<Record<string, unknown>> };
  };
  const routes = record.notifications?.routes ?? [];
  let changed = false;
  for (const route of routes) {
    const createdBy = typeof route.createdBy === "string" ? route.createdBy : "";
    for (const target of (route.deliver as Array<Record<string, unknown>>) ?? []) {
      if (target.kind !== "agent" || typeof target.task !== "string") continue;
      const from = target.task;
      const mine = report.idMap.tasks.filter((m) => m.workspaceId === ws && m.from === from);
      const hit =
        mine.find((m) => m.ownerId === createdBy) ?? (mine.length === 1 ? mine[0] : undefined);
      report.routes.push({ workspaceId: ws, routeId: String(route.id), from, to: hit?.to ?? null });
      if (hit) {
        target.task = hit.to;
        changed = true;
      } else {
        refuse({
          workspaceId: ws,
          ownerId: createdBy,
          kind: "route",
          id: String(route.id),
          reason: `names task ${from}, which was not imported: left as it is (it fails visibly)`,
        });
      }
    }
  }
  if (!changed) return;
  if (!existsSync(backup)) {
    copyFileSync(path, backup);
  }
  atomicWrite(path, `${JSON.stringify(record, null, 2)}\n`);
}

// ── Run ───────────────────────────────────────────────────────────────────

function sourceDetail(ws: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const events: Record<string, number> = {};
  let convBytes = 0;
  for (const owner of listDirs(join(SRC_WS, ws, "conversations"))) {
    for (const f of readdirSync(join(SRC_WS, ws, "conversations", owner))) {
      const p = join(SRC_WS, ws, "conversations", owner, f);
      convBytes += statSync(p).size;
      for (const line of readFileSync(p, "utf-8").split("\n").slice(1)) {
        try {
          const e = JSON.parse(line) as { type?: string };
          if (typeof e.type === "string") tally(events, e.type);
        } catch {
          /* torn lines are counted by the import */
        }
      }
    }
  }
  const schedules: Record<string, number> = {};
  for (const owner of listDirs(join(SRC_WS, ws, "tasks"))) {
    for (const f of readdirSync(join(SRC_WS, ws, "tasks", owner)).filter((n) =>
      n.endsWith(".json"),
    )) {
      try {
        const t = JSON.parse(readFileSync(join(SRC_WS, ws, "tasks", owner, f), "utf-8")) as {
          schedule?: { type?: string };
          kind?: string;
        };
        tally(schedules, t.kind === "oneoff" ? "oneoff" : (t.schedule?.type ?? "none"));
      } catch {
        /* refused by the import */
      }
    }
  }
  let fileBytes = 0;
  for (const owner of listDirs(join(SRC_WS, ws, "files"))) {
    for (const f of readdirSync(join(SRC_WS, ws, "files", owner)))
      fileBytes += statSync(join(SRC_WS, ws, "files", owner, f)).size;
  }
  out.eventsByType = events;
  out.conversationBytes = convBytes;
  out.fileBytes = fileBytes;
  out.tasksBySchedule = schedules;
  return out;
}

async function main(): Promise<void> {
  let convBytes = 0;
  for (const ws of workspaces) {
    report.sourceDetail[ws] = sourceDetail(ws);
    convBytes += report.sourceDetail[ws].conversationBytes as number;
  }
  try {
    const fs = statfsSync(WORK);
    const free = fs.bavail * fs.bsize;
    report.disk.freeBytes = free;
    report.disk.conversationCopyBytes = convBytes;
    report.disk.fits = free > convBytes * 1.2;
  } catch {
    /* statfs unavailable */
  }

  // Files first, with no files server running: state.json is written before any load.
  const filesDir = join(WORK, "plugin-data", "files");
  for (const ws of workspaces) writeFiles(ws, filesDir);

  const conversations = await startPlugin("conversations");
  const tasks = await startPlugin("tasks");
  const files = await startPlugin("files");
  const consents = openRunConsents(WORK);
  try {
    for (const ws of workspaces) {
      await importConversations(conversations, ws);
      await verifyConversations(conversations, ws);
      await verifyFiles(files, ws);
      await importTasks(tasks, consents, ws);
      rewriteRoutes(ws);
    }
  } finally {
    await consents.close();
    for (const p of [conversations, tasks, files]) await p.client.close().catch(() => {});
  }
}

function pad(s: string | number, n: number): string {
  return String(s).padEnd(n);
}

function print(): void {
  const L: string[] = [];
  L.push(`import-main-data ${report.mode}  ${IMPORT_NOW}`);
  L.push(`  source  ${SOURCE}`);
  L.push(`  wrote   ${WORK}${APPLY ? "" : "  (scratch; target untouched)"}`);
  L.push(`  archive ${JSON.stringify(report.archive)}`);
  L.push(`  disk    ${JSON.stringify(report.disk)}`);
  L.push("");
  L.push(
    `${pad("workspace", 24)}${pad("owner", 24)}${pad("kind", 15)}${pad("source", 8)}${pad("new", 6)}${pad("present", 9)}${pad("refused", 9)}not-carried`,
  );
  for (const [ws, owners] of Object.entries(report.counts)) {
    for (const [owner, kinds] of Object.entries(owners)) {
      for (const [kind, c] of Object.entries(kinds)) {
        L.push(
          `${pad(ws, 24)}${pad(owner, 24)}${pad(kind, 15)}${pad(c.source, 8)}${pad(c.imported, 6)}${pad(c.alreadyPresent, 9)}${pad(c.refused, 9)}${c.notCarried}`,
        );
      }
    }
  }
  const list = (title: string, items: Item[]) => {
    L.push("", `${title} (${items.length})`);
    for (const i of items)
      L.push(
        `  ${i.workspaceId} ${i.ownerId ?? "-"} ${i.kind} ${i.id}${i.name ? ` "${i.name}"` : ""}: ${i.reason}`,
      );
  };
  list("REFUSED (owner to be told)", report.refusals);
  list("ADJUSTED", report.adjustments);
  list("NOT CARRIED", report.notCarried);
  list("CONFLICTS WITH THE TARGET", report.conflicts);
  L.push("", "EVENT RENAMES");
  for (const [k, v] of Object.entries(report.eventRenames)) L.push(`  ${k}: ${v}`);
  L.push("", "DROPPED");
  for (const [k, v] of Object.entries(report.eventsDropped)) L.push(`  ${k}: ${v}`);
  L.push("", "TASK ID MAP");
  for (const m of report.idMap.tasks)
    L.push(`  ${m.workspaceId} ${m.ownerId} ${m.from} -> ${m.to} "${m.name}"`);
  L.push("", "ROUTES");
  for (const r of report.routes)
    L.push(
      `  ${r.workspaceId} ${r.routeId}: ${r.from} -> ${r.to ?? "(not imported; left as it is)"}`,
    );
  L.push(
    "",
    `IDS KEPT: ${report.idMap.conversations.length} conversations, ${report.idMap.files.length} files, ${report.idMap.folders.length} folders (full list in --report)`,
  );
  if (report.overQuota.length) {
    L.push("", "OWNERS OVER QUOTA (imported anyway)");
    for (const o of report.overQuota) L.push(`  ${o.workspaceId} ${o.ownerId}: ${o.bytes} bytes`);
  }
  if (report.modelsOutsideAllowlist.length) {
    L.push("", "MODELS OUTSIDE THE ALLOWLIST");
    for (const m of report.modelsOutsideAllowlist)
      L.push(`  ${m.workspaceId} ${m.kind} ${m.id}: ${m.model}`);
  }
  const failed = report.verification.filter((v) => !v.ok);
  L.push(
    "",
    `VERIFIED THROUGH THE PLUGINS: ${report.verification.length - failed.length}/${report.verification.length} checks pass`,
  );
  for (const v of report.verification.filter((x) => !x.check.startsWith("run consent") || !x.ok)) {
    L.push(
      `  ${v.ok ? "ok  " : "FAIL"} ${v.workspaceId} ${v.ownerId ?? "-"} ${v.check}: ${v.detail}`,
    );
  }
  console.log(L.join("\n"));
}

try {
  await main();
} finally {
  releaseLock();
}
print();
if (args.report) writeFileSync(resolve(args.report), `${JSON.stringify(report, null, 2)}\n`);
process.exit(report.verification.some((v) => !v.ok) ? 1 : 0);
