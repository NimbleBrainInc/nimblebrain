/**
 * The files this server holds (CONTRACT.md §6): a cache on disk, indexed in memory. Each body
 * sits in a directory of its own with the grid made from it, so dropping one is one removal. A
 * restart drops them all: the host brings a file in again when a call needs it.
 *
 * One process owns a data directory. No name in it is taken from a call: a file's directory is a
 * hash of its workspace, owner and id, so no id can walk out of it or reach another owner's.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Kind } from "./grid.ts";
import type { GridSheet } from "./jobs.ts";

/** Whose files a call reaches. */
export interface Caller {
  workspaceId: string;
  ownerId: string;
}

export interface HeldFile extends Caller {
  id: string;
  kind: Kind;
  dir: string;
  bodyPath: string;
  gridPath: string;
  /** The grid, made on first use and shared by every call that waits for it. */
  grid: Promise<GridSheet[]> | null;
  /** What it takes on disk: its body, and its grid once made. */
  bytes: number;
  lastUsed: number;
  /** How many calls are reading it: it is not dropped to make room meanwhile. */
  readers: number;
  /** Aborted when it is dropped, which ends what still reads it. */
  dropped: AbortController;
}

/** A load the host began: where its body goes, and until when. */
export interface OpenLoad extends Caller {
  loadId: string;
  fileId: string;
  kind: Kind;
  size: number;
  /** The body the last PUT stored, once one did. */
  path: string;
  expiresAt: number;
  completed: boolean;
  /** Aborted when the load is forgotten, which ends a body still arriving for it. */
  forgotten: AbortController;
}

export interface HeldOptions {
  dataDir: string;
  now: () => number;
  /** How long a file no call has used is held, at most 24 hours. */
  idleMs: number;
  /** The most bytes held at once, bodies and grids together. */
  maxBytes: number;
}

/** How long past its URL's expiry a load may be completed, as the files contract's upload (§6). */
export const COMPLETION_GRACE_MS = 300_000;

export class Held {
  readonly #opts: HeldOptions;
  readonly #files = new Map<string, HeldFile>();
  readonly #loads = new Map<string, OpenLoad>();
  readonly #filesDir: string;
  readonly #loadsDir: string;

  constructor(opts: HeldOptions) {
    this.#opts = opts;
    this.#filesDir = join(opts.dataDir, "files");
    this.#loadsDir = join(opts.dataDir, "loads");
    for (const dir of [this.#filesDir, this.#loadsDir]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
  }

  /** The caller's held file, marked used, or undefined. */
  use(caller: Caller, id: string): HeldFile | undefined {
    const file = this.#files.get(keyOf(caller, id));
    if (file) file.lastUsed = this.#opts.now();
    return file;
  }

  openLoad(load: Omit<OpenLoad, "loadId" | "path" | "completed" | "forgotten">): OpenLoad {
    const loadId = randomBytes(16).toString("hex");
    const open = {
      ...load,
      loadId,
      path: join(this.#loadsDir, loadId),
      completed: false,
      forgotten: new AbortController(),
    };
    this.#loads.set(loadId, open);
    return open;
  }

  /** The caller's load while it may still be completed, or undefined. */
  load(caller: Caller, loadId: string): OpenLoad | undefined {
    const load = this.#loads.get(loadId);
    if (!load || load.workspaceId !== caller.workspaceId || load.ownerId !== caller.ownerId) {
      return undefined;
    }
    return load.expiresAt + COMPLETION_GRACE_MS > this.#opts.now() ? load : undefined;
  }

  /**
   * Hold the body a load stored. False when none is stored, or one of another length. Completing
   * a load again, or one of a file already held, holds what is there.
   */
  complete(load: OpenLoad): boolean {
    if (this.use(load, load.fileId)) {
      this.#endLoad(load);
      return true;
    }
    if (statSync(load.path, { throwIfNoEntry: false })?.size !== load.size) return false;
    const dir = join(this.#filesDir, keyOf(load, load.fileId));
    mkdirSync(dir, { recursive: true });
    const file: HeldFile = {
      workspaceId: load.workspaceId,
      ownerId: load.ownerId,
      id: load.fileId,
      kind: load.kind,
      dir,
      bodyPath: join(dir, "body"),
      gridPath: join(dir, "grid.duckdb"),
      grid: null,
      bytes: load.size,
      lastUsed: this.#opts.now(),
      readers: 0,
      dropped: new AbortController(),
    };
    renameSync(load.path, file.bodyPath);
    this.#files.set(keyOf(load, load.fileId), file);
    this.#endLoad(load);
    this.makeRoom(file);
    return true;
  }

  /** A completed load keeps its id for a repeat; its body is gone to the file it made. */
  #endLoad(load: OpenLoad): void {
    load.completed = true;
    rmSync(load.path, { force: true });
  }

  /** Drop the longest unused files until what is held fits, keeping `keep` and any being read. */
  makeRoom(keep: HeldFile): void {
    let total = 0;
    for (const file of this.#files.values()) total += file.bytes;
    const oldest = [...this.#files.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    for (const file of oldest) {
      if (total <= this.#opts.maxBytes) return;
      if (file === keep || file.readers > 0) continue;
      this.#drop(file);
      total -= file.bytes;
    }
  }

  /** Drop what no call has used within the idle time, and loads past completing. */
  sweep(): void {
    const now = this.#opts.now();
    for (const file of [...this.#files.values()]) {
      if (file.lastUsed + this.#opts.idleMs <= now) this.#drop(file);
    }
    for (const load of [...this.#loads.values()]) {
      if (load.expiresAt + COMPLETION_GRACE_MS <= now) this.#forgetLoad(load);
    }
  }

  /** Drop everything of a workspace, across its owners, and answer how many files it was. */
  deleteWorkspace(workspaceId: string): number {
    const files = [...this.#files.values()].filter((f) => f.workspaceId === workspaceId);
    for (const file of files) this.#drop(file);
    for (const load of [...this.#loads.values()]) {
      if (load.workspaceId === workspaceId) this.#forgetLoad(load);
    }
    return files.length;
  }

  #forgetLoad(load: OpenLoad): void {
    this.#loads.delete(load.loadId);
    load.forgotten.abort();
    rmSync(load.path, { force: true });
  }

  #drop(file: HeldFile): void {
    this.#files.delete(keyOf(file, file.id));
    file.dropped.abort();
    rmSync(file.dir, { recursive: true, force: true });
  }
}

function keyOf({ workspaceId, ownerId }: Caller, id: string): string {
  return createHash("sha256")
    .update(JSON.stringify([workspaceId, ownerId, id]))
    .digest("hex");
}
