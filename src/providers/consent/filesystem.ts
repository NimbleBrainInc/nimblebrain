import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { RunConsent, RunConsentKey, RunConsents } from "./types.ts";

/**
 * Run consents on the local filesystem: the implementation that ships in the
 * box, for one runtime process (`multiProcess: false`). It is durable: a
 * provider opened again on the directory reads every record as it was.
 *
 * - **One directory per workspace, one JSON file per record**:
 *   `<dir>/<sha256(workspaceId)>/<sha256(JSON [contract, ownerId, subject])>.json`.
 *   The hashes keep any id a safe file name, and JSON of the triple is an
 *   encoding no split of one string can alias, so the key is the path and a
 *   read needs no index. Deleting a workspace removes its directory and syncs
 *   the parent, so the removal survives a crash as a write does.
 * - **Every write is atomic and synced.** A record is written to a temp file,
 *   fsynced, renamed over its name, and the directory fsynced, so a reader sees
 *   the old record or the new one, and a write that resolved survives a crash.
 *   A temp file left by a crash is never read as a record, and is removed at
 *   open.
 * - **Each method decides and writes in one synchronous step**, so two calls in
 *   the process never interleave. It takes no lock of its own: the runtime's
 *   work queue already holds the work directory for one process.
 *
 * The runtime places the directory at `<workDir>/consent`: instance-level,
 * never under a workspace.
 */
export interface FilesystemRunConsentsOptions {
  /** The directory the provider owns. Created if absent. */
  dir: string;
}

const TEMP_SUFFIX = ".tmp";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function checkKey(key: RunConsentKey): void {
  if (
    !isText(key.contract) ||
    !isText(key.workspaceId) ||
    !isText(key.ownerId) ||
    !isText(key.subject)
  ) {
    throw new Error(
      "a run consent key needs a non-empty contract, workspaceId, ownerId and subject",
    );
  }
}

function checkConsent(consent: RunConsent): void {
  if (!Array.isArray(consent.tools) || consent.tools.length === 0) {
    throw new Error("a run consent needs at least one tool");
  }
  if (!consent.tools.every(isText)) throw new Error("a run consent's tools are non-empty strings");
}

/** Sync `dir`, so a rename or a removal inside it survives a crash. */
function syncDir(dir: string): void {
  const dirFd = openSync(dir, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/** Write `text` to `path` atomically and durably: temp file, fsync, rename, fsync the directory. */
function writeSynced(dir: string, path: string, text: string): void {
  const tmp = `${path}.${process.pid}${TEMP_SUFFIX}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  syncDir(dir);
}

/** Remove the temp files a crash left under `dir`, one level of workspace directories deep. */
function sweepTemps(dir: string): void {
  for (const ws of readdirSync(dir, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    const wsDir = join(dir, ws.name);
    for (const name of readdirSync(wsDir)) {
      if (name.endsWith(TEMP_SUFFIX)) unlinkSync(join(wsDir, name));
    }
  }
}

export function createFilesystemRunConsents(opts: FilesystemRunConsentsOptions): RunConsents {
  const { dir } = opts;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepTemps(dir);
  let closed = false;

  const open = () => {
    if (closed) throw new Error("the run consents provider is closed");
  };
  const workspaceDir = (workspaceId: string) => join(dir, sha256(workspaceId));
  const recordPath = (key: RunConsentKey) =>
    join(
      workspaceDir(key.workspaceId),
      `${sha256(JSON.stringify([key.contract, key.ownerId, key.subject]))}.json`,
    );

  return {
    multiProcess: false,

    async put(key, consent) {
      open();
      checkKey(key);
      checkConsent(consent);
      const wsDir = workspaceDir(key.workspaceId);
      mkdirSync(wsDir, { recursive: true, mode: 0o700 });
      const record = { ...key, tools: [...consent.tools] };
      writeSynced(wsDir, recordPath(key), `${JSON.stringify(record)}\n`);
    },

    async get(key) {
      open();
      checkKey(key);
      let text: string;
      try {
        text = readFileSync(recordPath(key), "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
      const record = JSON.parse(text) as RunConsentKey & RunConsent;
      return { tools: [...record.tools] };
    },

    async deleteWorkspace(workspaceId) {
      open();
      if (!isText(workspaceId)) throw new Error("deleteWorkspace needs a non-empty workspaceId");
      rmSync(workspaceDir(workspaceId), { recursive: true, force: true });
      syncDir(dir);
    },

    async close() {
      closed = true;
    },
  };
}
