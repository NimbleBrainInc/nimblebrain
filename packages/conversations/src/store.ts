/**
 * Conversations on the local filesystem: one JSONL file per conversation, line 1 its header
 * and every later line one event, under the data directory:
 *
 *   <data>/workspaces/<workspaceId>/conversations/<ownerId>/<conversationId>.jsonl
 *
 * The layout is the runtime's own conversation layout under its work directory, so the
 * plugin and a runtime given the same directory read and write the same files.
 *
 * - **The path is the scope.** Every call opens the one owner partition of the one
 *   workspace its scope names; nothing resolves an id across partitions. A conversation in
 *   another partition is never opened, so it answers as one that does not exist.
 * - **Workspaces are the host's.** A workspace the host stamps exists; `create` makes its
 *   storage on first use, and one with no storage reads as a workspace with no
 *   conversations. `delete_workspace` purges that storage (leaving a directory that holds
 *   anything else, such as a runtime's own workspace in a shared directory).
 * - **`create` publishes its first events with the header as one file**, written beside it,
 *   fsynced and linked into place, so across a crash a conversation exists with all of them
 *   or not at all.
 * - **`seq` is position.** An event's `seq` is its place among the file's event lines
 *   (lines after line 1 that are objects with a string `ts` and `type`), from 1. Lines are
 *   only appended, so a `seq` never changes. A torn line is not an event and has no `seq`.
 * - **An id is unique within its workspace.** `create` refuses an id any owner's partition
 *   of the workspace holds, though every read still opens only the caller's own partition.
 * - **A read that fails is an error, never absence.** Only a file or directory that does not
 *   exist (ENOENT) reads as absent; any other failure throws, and the server answers it
 *   `internal_error`.
 * - **Writes to one conversation are serialized in this process.** One process owns a data
 *   directory; two processes writing one directory are not serialized against each other.
 */

import {
  appendFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CONTRACT } from "./contract.ts";
import type { ConversationHeader } from "./display.ts";
import { CorruptConversationError, isStoredEvent, type Scan, scanFile, summaryOf } from "./scan.ts";

/** The workspace and owner a call is walled to. */
export interface Scope {
  workspaceId: string;
  ownerId: string;
}

/** The conversation id grammar, read from the contract document (`$defs/conversation_id`). */
export const CONVERSATION_ID_RE = new RegExp(String(CONTRACT.$defs.conversation_id?.pattern));
const FILE_SUFFIX = ".jsonl";

/** The conversation id a file name holds, or undefined when it holds none. */
function idOfFile(name: string): string | undefined {
  if (!name.endsWith(FILE_SUFFIX)) return undefined;
  const id = name.slice(0, -FILE_SUFFIX.length);
  return CONVERSATION_ID_RE.test(id) ? id : undefined;
}

/** Whether an error is the filesystem saying a path does not exist. */
export function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Whether `value` can be one path segment: not empty, not `.` or `..`, no separator or NUL.
 * Scope ids become directory names, so one that is not a segment is no scope.
 */
export function isPathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\0]/.test(value)
  );
}

/** A conversation as `create` answers it, projected from the events it was created with. */
export interface CreatedConversation {
  id: string;
  createdAt: string;
  updatedAt: string;
  title: string | null;
  lastModel: string | null;
}

export class ConversationExistsError extends Error {}
export class ConversationNotFoundError extends Error {}
/** An append's `expectedSeq` was not the conversation's last `seq`. Nothing was written. */
export class SeqConflictError extends Error {}

/** A conversation found in scope. */
export interface Found {
  id: string;
  path: string;
  scan: Scan;
}

/** One stored event and its `seq`. */
export interface StoredEvent {
  seq: number;
  event: { ts: string; type: string; [key: string]: unknown };
}

export type ConversationStore = ReturnType<typeof createStore>;

/** Each event line of a file's text after line 1, read by the same rule as a scan. */
function eventsOfText(text: string): StoredEvent[] {
  let start = 0;
  while (start < text.length && text[start] === "\n") start++;
  const firstNl = text.indexOf("\n", start);
  if (firstNl < 0) return [];
  const rest = text.slice(firstNl + 1);
  const lastNl = rest.lastIndexOf("\n");
  const lines = rest.slice(0, Math.max(lastNl, 0)).split("\n");
  const tail = rest.slice(lastNl + 1);
  if (tail) lines.push(tail);
  const out: StoredEvent[] = [];
  for (const line of lines) {
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isStoredEvent(parsed)) {
      out.push({ seq: out.length + 1, event: parsed as StoredEvent["event"] });
    }
  }
  return out;
}

async function endsWithNewline(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/** A directory's entries; none when it does not exist. Any other failure throws. */
async function readdirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** A file's text, or null when it does not exist. Any other failure throws. */
async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Write `text` to a new file at `path` and make it durable: written whole, then fsynced. */
export async function writeDurably(path: string, text: string): Promise<void> {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Make a directory's entries durable, so a file just linked into it survives a crash. */
async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Publish a file that must not exist yet, whole or not at all, across a crash: its contents
 * are written to a temporary sibling and fsynced, then linked to `path` (which refuses an
 * existing file, so an id held already stays refused) and the directory fsynced. A failure
 * at any step leaves no file at `path`; the temporary sibling is removed, and one a crash
 * leaves behind ends in no `.jsonl`, so no read takes it for a conversation.
 */
async function publishNew(
  path: string,
  text: string,
  id: string,
  write: (path: string, text: string) => Promise<void>,
): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `.${id}.${crypto.randomUUID()}.tmp`);
  try {
    await write(temp, text);
    try {
      await link(temp, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ConversationExistsError(`conversation ${id} already exists`);
      }
      throw err;
    }
    await syncDir(dir);
  } finally {
    // Gone once linked or never made; one left behind is inert, and a purge removes it.
    await unlink(temp).catch(() => {});
  }
}

/** What a test may replace in a store. */
export interface StoreOptions {
  /** How a new file's contents are written and made durable: {@link writeDurably}. */
  writeNew?: (path: string, text: string) => Promise<void>;
}

export function createStore(dataDir: string, opts: StoreOptions = {}) {
  const writeNew = opts.writeNew ?? writeDurably;
  const root = resolve(dataDir);
  const scans = new Map<string, Scan>();
  const queues = new Map<string, Promise<unknown>>();

  const workspaceDir = (workspaceId: string) => join(root, "workspaces", workspaceId);
  const conversationsDir = (workspaceId: string) =>
    join(workspaceDir(workspaceId), "conversations");
  const ownerDir = (s: Scope) => join(conversationsDir(s.workspaceId), s.ownerId);
  const fileOf = (s: Scope, id: string) => join(ownerDir(s), `${id}.jsonl`);

  /** Run `fn` after every earlier write to `path` has settled. */
  function serialized<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prior = queues.get(path) ?? Promise.resolve();
    const next = prior.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(path, settled);
    void settled.then(() => {
      if (queues.get(path) === settled) queues.delete(path);
    });
    return next;
  }

  async function scanOf(path: string): Promise<Scan | null> {
    try {
      const scan = await scanFile(path, scans.get(path));
      if (scan) scans.set(path, scan);
      else scans.delete(path);
      return scan;
    } catch (err) {
      scans.delete(path);
      throw err;
    }
  }

  /**
   * The conversation `id` in scope, or null when it is not there. A file whose header does
   * not read throws {@link CorruptConversationError}; one whose header names another owner
   * or id is not this conversation, and reads as absent.
   */
  async function find(scope: Scope, id: string): Promise<Found | null> {
    if (!CONVERSATION_ID_RE.test(id)) return null;
    const path = fileOf(scope, id);
    const scan = await scanOf(path);
    if (!scan || scan.header.id !== id || scan.header.ownerId !== scope.ownerId) return null;
    return { id, path, scan };
  }

  /** Every readable conversation in scope. A file that does not read is left out. */
  async function list(scope: Scope): Promise<Found[]> {
    const out: Found[] = [];
    for (const name of await readdirOrEmpty(ownerDir(scope))) {
      const id = idOfFile(name);
      if (!id) continue;
      try {
        const found = await find(scope, id);
        if (found) out.push(found);
      } catch (err) {
        if (!(err instanceof CorruptConversationError)) throw err;
      }
    }
    return out;
  }

  /** Whether any owner's partition of the workspace holds `id`. */
  async function heldInWorkspace(workspaceId: string, id: string): Promise<boolean> {
    for (const owner of await readdirOrEmpty(conversationsDir(workspaceId))) {
      try {
        await stat(join(conversationsDir(workspaceId), owner, `${id}${FILE_SUFFIX}`));
        return true;
      } catch (err) {
        if (!isMissing(err) && (err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
      }
    }
    return false;
  }

  /** A conversation `create` just wrote, as it answers it: projected from its events, if any. */
  async function created(
    path: string,
    id: string,
    now: string,
    hasEvents: boolean,
  ): Promise<{ conversation: CreatedConversation; lastSeq: number }> {
    const scan = hasEvents ? await scanOf(path) : null;
    const meta = scan ? summaryOf(scan).meta : null;
    const conversation = {
      id,
      createdAt: now,
      updatedAt: meta?.updatedAt ?? now,
      title: meta?.title ?? null,
      lastModel: meta?.lastModel ?? null,
    };
    return { conversation, lastSeq: scan?.events ?? 0 };
  }

  /**
   * Create a conversation at `now` (the call's context clock), with its first events, as one
   * file published whole (the header and every event line), so across a crash it exists with
   * all of them or not at all. An id is unique within its workspace, so a
   * named one any owner holds there is refused; creates of one id in one workspace are
   * serialized, so two never both pass the check. Answers the conversation projected from
   * those events, and its last `seq`.
   */
  async function create(
    scope: Scope,
    input: { id?: string; events?: ReadonlyArray<Record<string, unknown>> },
    now: string,
  ): Promise<{ conversation: CreatedConversation; lastSeq: number }> {
    const events = input.events ?? [];
    const id = input.id ?? `conv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const path = fileOf(scope, id);
    return serialized(`create:${JSON.stringify([scope.workspaceId, id])}`, () =>
      serialized(path, async () => {
        if (await heldInWorkspace(scope.workspaceId, id)) {
          throw new ConversationExistsError(`conversation ${id} already exists`);
        }
        // The host stamped this workspace, so it exists: its storage is made on first use.
        await mkdir(ownerDir(scope), { recursive: true });
        const header = {
          id,
          createdAt: now,
          updatedAt: now,
          title: null,
          lastModel: null,
          ownerId: scope.ownerId,
        };
        const lines = [header, ...events].map((line) => `${JSON.stringify(line)}\n`);
        await publishNew(path, lines.join(""), id, writeNew);
        scans.delete(path);
        return created(path, id, now, events.length > 0);
      }),
    );
  }

  /**
   * Append events in order, all in one write; returns the last one's `seq`. With
   * `expectedSeq`, only when the conversation's last `seq` equals it, judged inside the same
   * serialized step as the write; otherwise {@link SeqConflictError} and nothing is written.
   */
  async function append(
    scope: Scope,
    id: string,
    events: ReadonlyArray<Record<string, unknown>>,
    expectedSeq?: number,
  ): Promise<number> {
    if (!CONVERSATION_ID_RE.test(id)) throw new ConversationNotFoundError(id);
    return serialized(fileOf(scope, id), async () => {
      const found = await find(scope, id);
      if (!found) throw new ConversationNotFoundError(id);
      if (expectedSeq !== undefined && expectedSeq !== found.scan.events) {
        throw new SeqConflictError(
          `conversation ${id} is at seq ${found.scan.events}, not the expected ${expectedSeq}`,
        );
      }
      if (events.length === 0) return found.scan.events;
      // A torn last line stays its own line, so the batch never splices onto it.
      const separator = (await endsWithNewline(found.path)) ? "" : "\n";
      const body = events.map((e) => JSON.stringify(e)).join("\n");
      await appendFile(found.path, `${separator}${body}\n`);
      return found.scan.events + events.length;
    });
  }

  /** Every event of a conversation in scope, with its `seq`; null when it is not there. */
  async function events(scope: Scope, id: string): Promise<StoredEvent[] | null> {
    const found = await find(scope, id);
    if (!found) return null;
    const text = await readOrNull(found.path);
    return text === null ? null : eventsOfText(text);
  }

  /** A conversation's header and raw text, for the public reads; null when not there. */
  async function load(
    scope: Scope,
    id: string,
  ): Promise<{ found: Found; header: ConversationHeader; text: string } | null> {
    const found = await find(scope, id);
    if (!found) return null;
    const text = await readOrNull(found.path);
    return text === null ? null : { found, header: found.scan.header, text };
  }

  async function remove(scope: Scope, id: string): Promise<boolean> {
    if (!CONVERSATION_ID_RE.test(id)) return false;
    const path = fileOf(scope, id);
    return serialized(path, async () => {
      // A file in the owner's partition that does not read is still theirs to delete.
      const found = await find(scope, id).catch((err: unknown) => {
        if (err instanceof CorruptConversationError) return { path };
        throw err;
      });
      if (!found) return false;
      try {
        await unlink(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
      scans.delete(path);
      return true;
    });
  }

  /** Purge every owner's conversations in a workspace and its storage; returns how many it removed. */
  async function removeWorkspace(workspaceId: string): Promise<number> {
    let removed = 0;
    const convDir = conversationsDir(workspaceId);
    for (const ownerId of await readdirOrEmpty(convDir)) {
      const dir = join(convDir, ownerId);
      for (const name of await readdirOrEmpty(dir)) {
        const id = idOfFile(name);
        if (!id) continue;
        const path = join(dir, name);
        const gone = await serialized(path, async () => {
          try {
            await unlink(path);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw err;
          }
          scans.delete(path);
          return true;
        });
        if (gone) removed++;
      }
      await rmdir(dir).catch(() => {});
    }
    await rm(convDir, { recursive: true, force: true });
    await rmdir(workspaceDir(workspaceId)).catch(() => {});
    return removed;
  }

  return { root, find, list, create, append, events, load, remove, removeWorkspace };
}
