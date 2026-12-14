/**
 * The plugin's storage on the local filesystem, one directory per workspace:
 *
 *   <data>/workspaces/<workspaceId>/state.json     everything but ended runs: definitions,
 *                                                   open runs, fences,
 *                                                   batches and their items, idempotency keys
 *   <data>/workspaces/<workspaceId>/runs-<n>.jsonl ended runs, one JSON record per line, at most
 *                                                   {@link LOG_FILE_RUNS} a file
 *   <data>/workspaces/<workspaceId>/blobs/<name>.json  write-once data too large for the state:
 *                                                   a run's input, the answer begin_run gave
 *                                                   (its work spec), a run's result, a
 *                                                   batch's item inputs
 *
 * - **Every call is one transaction** ({@link Store.mutate}): it changes the workspace in
 *   memory, then its blobs are written, then its ended runs are appended to the log, then
 *   `state.json` is replaced atomically (written beside it, fsynced, renamed). `state.json`
 *   is the only commit point, and it records the log's files and their committed lengths
 *   (`state.log`): an append is committed by the replace that records the new length. A crash
 *   before the rename leaves the call undone, and the host's retry applies it whole. A call
 *   that throws evicts the workspace from memory, so its partial changes are never seen.
 * - **A call that changed nothing writes nothing.** The state's serialization is compared
 *   with the one last committed (or loaded); with no blob, ended run or removal either,
 *   no file is written and no directory made. Mutators change plain objects in many
 *   modules, so the comparison stands in for a dirty flag each would have to set; it can
 *   only over-detect (a reordered key), never miss, since the disk holds exactly that string.
 * - **Loading cuts each log file to its committed length** before anything reads or appends,
 *   which drops an uncommitted append and a torn tail alike, then folds them in order (the last
 *   line per run id wins).
 * - **Removing ended runs rewrites only the files that hold them.** The log is a list of files
 *   in the order runs ended, the last one appended to, so the oldest runs sit in its first
 *   files and a removal costs what it removes, not what the log holds. What is left of a file
 *   is written to new files, and the replace that names them commits it; files the state does
 *   not name, and blobs no record names, are removed on load.
 * - **Dropped blobs are unlinked after the commit**, a few at a time with other calls between
 *   ({@link Store.sweep}): no record names them, so a crash part way leaves files the next load
 *   removes. Unlinking is the one cost of a removal that grows with files, not bytes.
 * - **`state.version` names the layout**, and a workspace whose version this build does not know
 *   is refused before any file of it is touched: reading a newer layout as an older one would
 *   delete the files it does not see named.
 * - **One process owns a data directory.** Every transaction is synchronous, so the calls
 *   of one process never interleave; two processes on one directory are not serialized.
 * - **The workspace id is a path segment**; the owner is never part of a path.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  emptyState,
  type LogFile,
  MAX_DELIVER_TARGETS,
  type RunRecord,
  type WorkspaceState,
} from "./model.ts";

/**
 * The most runs a log file is written with: a call that ends more fills several, since one
 * `due` can end a run for every once it finds missed. A longer file, from a layout version 1
 * workspace, takes no more and is split by the first removal that touches it.
 */
export const LOG_FILE_RUNS = 1000;

/** Every `state.version` this build reads. */
const LAYOUT_VERSIONS: ReadonlySet<unknown> = new Set([1, 2]);

/** How many dropped blobs {@link Store.sweep} unlinks before it lets other calls run. */
const SWEEP_SLICE = 100;

/** Whether `value` can be one path segment: not empty, not `.` or `..`, no separator or NUL. */
export function isPathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\0]/.test(value)
  );
}

/** A loaded workspace: its state and its ended runs. */
export interface Workspace {
  id: string;
  state: WorkspaceState;
  ended: Map<string, RunRecord>;
  /** The ids each log file holds, by file name. */
  logged: Map<string, Set<string>>;
}

/** What one call does to a workspace, applied when it commits. */
export interface Tx {
  ws: Workspace;
  /** End a run: it leaves `open` and is appended to the log. */
  endRun(run: RunRecord): void;
  /** Remove ended runs from the log. */
  dropEnded(ids: Iterable<string>): void;
  putBlob(name: string, value: unknown): void;
  dropBlob(name: string): void;
  readBlob<T>(name: string): T | undefined;
  /** Something `due` answers changed: the hint is sent once the call commits. */
  changed(): void;
}

export class Store {
  readonly #root: string;
  readonly #cache = new Map<string, Workspace>();
  /** Each cached workspace's state as `state.json` holds it (or would, when it has none). */
  readonly #committed = new Map<string, string>();
  readonly #listeners = new Set<(workspaceId: string) => void>();
  /** Blob files committed calls dropped, not yet unlinked. */
  #dropped: string[] = [];
  #sweeping: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#root = join(dataDir, "workspaces");
  }

  /** Call `listener` with the workspace id after a committed call changed what `due` answers. */
  onChange(listener: (workspaceId: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Run `fn` against the workspace and commit what it did; nothing is kept when it throws. */
  mutate<T>(workspaceId: string, fn: (tx: Tx) => T): T {
    const ws = this.#load(workspaceId);
    const effects = new Effects(this.#dir(workspaceId), ws);
    try {
      const result = fn(effects.tx);
      this.#committed.set(workspaceId, effects.commit(this.#committed.get(workspaceId)));
      for (const path of effects.dropped()) this.#dropped.push(path);
      if (effects.hint) {
        for (const listener of this.#listeners) listener(workspaceId);
      }
      return result;
    } catch (err) {
      this.#evict(workspaceId);
      throw err;
    }
  }

  /**
   * Unlink the blobs committed calls dropped since the last sweep, resolving once they are
   * gone, and at once when there are none, so only a call that dropped some waits. Other calls
   * run between slices. Never rejects: a file it cannot remove is named by no record, and the
   * next load removes it.
   */
  sweep(): Promise<void> {
    if (this.#dropped.length === 0) return Promise.resolve();
    const paths = this.#dropped;
    this.#dropped = [];
    this.#sweeping = this.#sweeping.then(() => unlinkAll(paths));
    return this.#sweeping;
  }

  /** Run a read-only `fn` against the workspace; nothing is committed. */
  view<T>(workspaceId: string, fn: (tx: Tx) => T): T {
    const ws = this.#load(workspaceId);
    return fn(new Effects(this.#dir(workspaceId), ws).tx);
  }

  /** Read the workspace. A workspace with no storage reads as an empty one. */
  read<T>(
    workspaceId: string,
    fn: (ws: Workspace, readBlob: <B>(n: string) => B | undefined) => T,
  ): T {
    const dir = this.#dir(workspaceId);
    return fn(this.#load(workspaceId), (name) => readBlobFile(dir, name));
  }

  /** Remove every record and file held for the workspace. */
  removeWorkspace(workspaceId: string): void {
    this.#evict(workspaceId);
    rmSync(this.#dir(workspaceId), { recursive: true, force: true });
  }

  #evict(workspaceId: string): void {
    this.#cache.delete(workspaceId);
    this.#committed.delete(workspaceId);
  }

  #dir(workspaceId: string): string {
    if (!isPathSegment(workspaceId)) throw new Error(`not a workspace id: ${workspaceId}`);
    return join(this.#root, workspaceId);
  }

  #load(workspaceId: string): Workspace {
    const hit = this.#cache.get(workspaceId);
    if (hit) return hit;
    const dir = this.#dir(workspaceId);
    const statePath = join(dir, "state.json");
    const state = existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, "utf-8")) as WorkspaceState)
      : emptyState();
    if (!LAYOUT_VERSIONS.has(state.version)) {
      throw new Error(
        `workspace ${workspaceId} is stored in layout version ${String(state.version)}, which this build does not know; its files are left as they are. Run the build that wrote it, or a newer one.`,
      );
    }
    state.log ??= emptyState().log;
    const ws: Workspace = { id: workspaceId, state, ...readCommittedLog(dir, state.log) };
    removeOrphanBlobs(dir, ws);
    this.#cache.set(workspaceId, ws);
    this.#committed.set(workspaceId, JSON.stringify(state));
    return ws;
  }
}

/** The effects of one call, collected while it runs and applied in commit order. */
class Effects {
  readonly #dir: string;
  readonly #ws: Workspace;
  readonly #ended: RunRecord[] = [];
  readonly #puts = new Map<string, unknown>();
  readonly #drops = new Set<string>();
  readonly #removed = new Set<string>();
  hint = false;
  readonly tx: Tx;

  constructor(dir: string, ws: Workspace) {
    this.#dir = dir;
    this.#ws = ws;
    this.tx = {
      ws,
      endRun: (run) => {
        delete ws.state.open[run.id];
        ws.ended.set(run.id, run);
        this.#ended.push(run);
      },
      dropEnded: (ids) => {
        for (const id of ids) {
          if (ws.ended.delete(id)) this.#removed.add(id);
        }
      },
      putBlob: (name, value) => {
        this.#drops.delete(name);
        this.#puts.set(name, value);
      },
      dropBlob: (name) => {
        this.#puts.delete(name);
        this.#drops.add(name);
      },
      readBlob: <T>(name: string) =>
        this.#puts.has(name) ? (this.#puts.get(name) as T) : readBlobFile<T>(this.#dir, name),
      changed: () => {
        this.hint = true;
      },
    };
  }

  /**
   * Apply the call's effects; answers the state's serialization as now committed. Nothing
   * is written when the state still reads as `committed` and the call left no other effect.
   */
  commit(committed: string | undefined): string {
    const unchanged =
      this.#puts.size === 0 &&
      this.#drops.size === 0 &&
      this.#ended.length === 0 &&
      this.#removed.size === 0;
    if (unchanged) {
      const text = JSON.stringify(this.#ws.state);
      if (text === committed) return text;
    }
    const blobs = join(this.#dir, "blobs");
    if (this.#puts.size > 0) mkdirSync(blobs, { recursive: true });
    for (const [name, value] of this.#puts)
      atomicWrite(blobPath(this.#dir, name), JSON.stringify(value));
    mkdirSync(this.#dir, { recursive: true });
    const state = this.#ws.state;
    const before = logFiles(state.log).map((f) => f.file);
    if (this.#removed.size > 0) this.#rewriteLog();
    if (this.#ended.length > 0) this.#appendToLog();
    state.version = state.log.sealed ? 2 : 1;
    const text = JSON.stringify(state);
    atomicWrite(join(this.#dir, "state.json"), text);
    const named = new Set(logFiles(state.log).map((f) => f.file));
    for (const file of before) {
      if (!named.has(file)) rmSync(join(this.#dir, file), { force: true });
    }
    return text;
  }

  /** The files of the blobs the call dropped. */
  dropped(): string[] {
    return [...this.#drops].map((name) => blobPath(this.#dir, name));
  }

  /**
   * Append the call's ended runs, filling the last file and starting others as each is full.
   * Committed together by the replace of `state.json` that records every length and file.
   */
  #appendToLog(): void {
    const { state, logged } = this.#ws;
    let rest = this.#ended;
    while (rest.length > 0) {
      const room = LOG_FILE_RUNS - (logged.get(state.log.file)?.size ?? 0);
      if (room <= 0) {
        const { file, length } = state.log;
        const sealed = [...(state.log.sealed ?? []), { file, length }];
        state.log = { ...newLogFile(state.log), sealed };
        continue;
      }
      const runs = rest.slice(0, room);
      rest = rest.slice(room);
      const { file, length } = state.log;
      const text = logText(runs);
      appendDurably(join(this.#dir, file), text);
      state.log = { ...state.log, length: length + Buffer.byteLength(text, "utf-8") };
      const ids = logged.get(file) ?? new Set();
      for (const run of runs) ids.add(run.id);
      logged.set(file, ids);
    }
  }

  /**
   * Replace each log file that holds a removed run with new files of what is left of it, in
   * the same place, and leave every other file as it is. Committed by the replace of
   * `state.json` that names the new files.
   */
  #rewriteLog(): void {
    const { state, logged, ended } = this.#ws;
    const appended = new Set(this.#ended.map((r) => r.id));
    let generation = nextGeneration(state.log);
    const files: LogFile[] = [];
    for (const entry of logFiles(state.log)) {
      const ids = [...(logged.get(entry.file) ?? [])];
      if (!ids.some((id) => this.#removed.has(id))) {
        files.push(entry);
        continue;
      }
      logged.delete(entry.file);
      const left = ids.flatMap((id) => (appended.has(id) ? [] : (ended.get(id) ?? [])));
      for (let i = 0; i < left.length; i += LOG_FILE_RUNS) {
        const runs = left.slice(i, i + LOG_FILE_RUNS);
        const text = logText(runs);
        const file = `runs-${generation++}.jsonl`;
        atomicWrite(join(this.#dir, file), text);
        logged.set(file, new Set(runs.map((r) => r.id)));
        files.push({ file, length: Buffer.byteLength(text, "utf-8") });
      }
    }
    const last = files.pop() ?? { file: `runs-${generation}.jsonl`, length: 0 };
    state.log = files.length > 0 ? { ...last, sealed: files } : last;
  }
}

async function unlinkAll(paths: readonly string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += SWEEP_SLICE) {
    for (const path of paths.slice(i, i + SWEEP_SLICE)) {
      try {
        rmSync(path, { force: true });
      } catch (err) {
        process.stderr.write(`nb-tasks: removing a dropped blob failed: ${String(err)}\n`);
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function blobPath(dir: string, name: string): string {
  if (!isPathSegment(name)) throw new Error(`not a blob name: ${name}`);
  return join(dir, "blobs", `${name}.json`);
}

function readBlobFile<T>(dir: string, name: string): T | undefined {
  const path = blobPath(dir, name);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : undefined;
}

/** Write a file whole or not at all: beside it, fsynced, then renamed over it. */
function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function appendDurably(path: string, text: string): void {
  appendFileSync(path, text);
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const LOG_FILE_RE = /^runs-(\d+)\.jsonl$/;

/** The log's files in order, the one appended to last. */
function logFiles(log: WorkspaceState["log"]): LogFile[] {
  return [...(log.sealed ?? []), { file: log.file, length: log.length }];
}

/** A generation number above every file the log names. */
function nextGeneration(log: WorkspaceState["log"]): number {
  return 1 + Math.max(...logFiles(log).map((f) => Number(LOG_FILE_RE.exec(f.file)?.[1] ?? 0)));
}

function newLogFile(log: WorkspaceState["log"]): LogFile {
  return { file: `runs-${nextGeneration(log)}.jsonl`, length: 0 };
}

function logText(runs: readonly RunRecord[]): string {
  return runs.map((r) => `${JSON.stringify(r)}\n`).join("");
}

/**
 * The committed ended runs: each log file cut to the length `state.json` committed (an
 * uncommitted append or a torn tail goes), folded in order with the last line per id winning.
 * Log files the state does not name are left from a removal and deleted.
 */
function readCommittedLog(
  dir: string,
  log: WorkspaceState["log"],
): Pick<Workspace, "ended" | "logged"> {
  const ended = new Map<string, RunRecord>();
  const logged = new Map<string, Set<string>>();
  if (!existsSync(dir)) return { ended, logged };
  const files = logFiles(log);
  const named = new Set(files.map((f) => f.file));
  for (const file of readdirSync(dir)) {
    if (LOG_FILE_RE.test(file) && !named.has(file)) unlinkSync(join(dir, file));
  }
  for (const { file, length } of files) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    if (statSync(path).size > length) truncateSync(path, length);
    const ids = new Set<string>();
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      const run = JSON.parse(line) as RunRecord;
      ended.set(run.id, run);
      ids.add(run.id);
    }
    logged.set(file, ids);
  }
  return { ended, logged };
}

/** The blob names the workspace's records refer to. */
function referencedBlobs(ws: Workspace): Set<string> {
  const names = new Set<string>();
  const runs = [...Object.values(ws.state.open), ...ws.ended.values()];
  for (const run of runs) {
    names.add(`input-${run.id}`);
    names.add(`answer-${run.id}`);
    names.add(`result-${run.id}`);
    for (let i = 0; i < MAX_DELIVER_TARGETS; i++) names.add(`delivery-${run.id}-${i}`);
  }
  for (const id of Object.keys(ws.state.batches)) names.add(`batch-${id}`);
  return names;
}

function removeOrphanBlobs(dir: string, ws: Workspace): void {
  const blobs = join(dir, "blobs");
  if (!existsSync(blobs)) return;
  const keep = referencedBlobs(ws);
  for (const file of readdirSync(blobs)) {
    const name = file.replace(/\.json$/, "");
    if (!keep.has(name) || !file.endsWith(".json")) unlinkSync(join(blobs, file));
  }
}
