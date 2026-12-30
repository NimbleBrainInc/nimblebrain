import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { log } from "../observability/log.ts";
import type { DeliveryRecord } from "../platform/schemas/notifications.ts";
import {
  NOTIFICATION_LIST_DEFAULT_LIMIT,
  NOTIFICATION_LIST_MAX_LIMIT,
} from "../platform/schemas/notifications.ts";
import type { EventSink } from "../run/types.ts";
import { ensureWorkspaceDir, type WorkspaceContext } from "../workspace/context.ts";
import {
  NOTIFICATION_LEVEL_RANK,
  type Notification,
  type NotificationEnvelope,
  type NotificationLevel,
  notificationId,
  notificationPresentation,
} from "./types.ts";

/**
 * The inbox — workspace-owned, path-authoritative (ADR-0003).
 *
 * Every item a connector emits for a workspace lands under
 * `workspaces/<wsId>/notifications/`, in an append-only JSONL file per day,
 * rolled and pruned the way the workspace audit log is. The directory is the
 * boundary: `Notification.workspaceId` is a denormalised convenience and no
 * read here can reach another workspace, because the store is constructed from
 * a {@link WorkspaceContext} that holds one and takes no workspace argument.
 *
 * There is no owner sub-partition, and that is deliberate. Conversations,
 * files and tasks are authored by a user and private to them; a
 * notification is authored by a *connector*, so ownership follows the
 * connector — any member who can reach its tools can read what it said. An
 * owner partition would file the inbox under whoever happened to be polling,
 * which is nobody.
 *
 * **Every filesystem call here is synchronous, and that is load-bearing.**
 * `markRead` is a read-modify-rewrite of a whole day file while `append` is
 * appending to the same one; they cannot interleave only because each method
 * runs to completion against the event loop. Converting one call to
 * `fs/promises` opens a window in which an append landing between `markRead`'s
 * read and its rename is silently dropped. If this ever needs to be async, it
 * needs a lock first.
 *
 * Reads scan the retained day files rather than consulting a cache. The volume
 * is a few events an hour per workspace against a 90-day retention, so the
 * scan is small, and every operation seeing exactly what is on disk matters
 * more than the microseconds: the poller and the tool surface read and write
 * this same tree.
 */

/** How long an item stays in the inbox. The workspace audit line outlives it. */
export const NOTIFICATION_RETENTION_DAYS = 90;

const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * Which end of the inbox a list reads from.
 *
 * `desc` answers "what is new" and is the default: an inbox is read newest
 * first. `asc` answers "what did I miss", and is the only one of the two that
 * pages — with `after` set to the highest `seq` already seen, successive calls
 * walk forward through a backlog instead of re-returning its newest page.
 */
export type NotificationOrder = "asc" | "desc";

/** Filters for {@link NotificationStore.list}. All optional; all narrowing. */
export interface NotificationListOptions {
  /** Only items nobody has marked read. */
  unreadOnly?: boolean;
  /** Minimum level, not an exact match — `attention` includes `urgent`. */
  level?: NotificationLevel;
  /** Only items from this connector. */
  source?: string;
  /** Only items with a `seq` greater than this. */
  after?: number;
  /** Only items with a `seq` less than this — the newest-first page before one held. */
  before?: number;
  /** Only these items, by `<source>:<eventId>`. */
  ids?: readonly string[];
  /** Only items whose `timestamp` is at or after this ISO 8601 instant. */
  since?: string;
  /** Only items whose title or event name contains this text, ignoring case. */
  query?: string;
  /** Page size, clamped to {@link NOTIFICATION_LIST_MAX_LIMIT}. */
  limit?: number;
  /** Newest first (default) or oldest first. See {@link NotificationOrder}. */
  order?: NotificationOrder;
}

/** Which unread items {@link NotificationStore.markMatchingRead} marks: a list's filters, to a cutoff. */
export interface NotificationMatch
  extends Pick<NotificationListOptions, "level" | "source" | "since" | "query"> {
  /** Only items with a `seq` at or below this. */
  through: number;
}

/** What an append did: the stored item, and whether this call created it. */
export interface NotificationAppendResult {
  item: Notification;
  created: boolean;
}

/** One item's identity, as `markRead` addresses it. */
export interface NotificationRef {
  source: string;
  eventId: string;
}

export interface NotificationStoreOptions {
  /**
   * Where `notification.created` goes. Required rather than optional because
   * the write and the event are one operation: an item that reached the inbox
   * without the browser hearing about it is an inbox that only refreshes on
   * reload, and an optional sink is how that happens silently at one call
   * site. Construct through `Runtime.getNotificationStore(wsId)` so every
   * store gets the runtime's own sink — the SSE stream and the workspace audit
   * log both hang off it.
   */
  eventSink: EventSink;
  retentionDays?: number;
}

export class NotificationStore {
  readonly #dir: string;
  readonly #wsId: string;
  readonly #retentionDays: number;
  readonly #eventSink: EventSink;

  constructor(ctx: WorkspaceContext, opts: NotificationStoreOptions) {
    this.#dir = ctx.getDataPath("notifications");
    this.#wsId = ctx.workspaceId;
    this.#eventSink = opts.eventSink;
    this.#retentionDays = opts.retentionDays ?? NOTIFICATION_RETENTION_DAYS;
  }

  /** The workspace this store is bound to. There is no way to address another. */
  get workspaceId(): string {
    return this.#wsId;
  }

  /**
   * Write one envelope to the inbox, stamping the runtime's fields on it.
   *
   * Idempotent on `(source, eventId)`: the transport is at-least-once, so a
   * second write of the same event is a no-op returning what is already
   * stored, and emits nothing. `seq` is assigned here and nowhere else, which
   * is what makes it monotonic per workspace however many connectors are
   * emitting.
   *
   * The durable write happens first and `notification.created` follows it. The
   * inbox is the guarantee; anything downstream of the event is best-effort
   * and never rolls the item back.
   */
  append(
    source: string,
    envelope: NotificationEnvelope,
    effectiveLevel?: NotificationLevel,
  ): NotificationAppendResult {
    const existing = this.#find(source, envelope.eventId);
    if (existing) return { item: existing, created: false };

    const presentation = notificationPresentation(envelope);
    const item: Notification = {
      envelope,
      source,
      workspaceId: this.#wsId,
      receivedAt: new Date().toISOString(),
      seq: this.#nextSeq(),
      // Stored only when the workspace's ceiling actually held the item below
      // the level its connector chose. The ceiling is the caller's to resolve:
      // it lives on the workspace record and this store is bound to a
      // directory, so a store that read it would be a second reader of a
      // decision the poller already made.
      ...(effectiveLevel !== undefined && effectiveLevel !== presentation.level
        ? { effectiveLevel }
        : {}),
      deliveries: [],
    };

    // The inbox dir is created on the first item a connector emits — but only
    // while the workspace is still there. See `ensureWorkspaceDir`.
    ensureWorkspaceDir(this.#dir);
    appendFileSync(this.#dayFile(item.receivedAt.slice(0, 10)), `${JSON.stringify(item)}\n`);
    this.prune();

    this.#eventSink.emit({
      type: "notification.created",
      data: {
        workspaceId: item.workspaceId,
        id: notificationId(item),
        seq: item.seq,
        source: item.source,
        name: item.envelope.name,
        level: presentation.level,
        title: presentation.title,
        ...(presentation.subject ? { subject: presentation.subject } : {}),
        receivedAt: item.receivedAt,
        unread: this.unreadCount(),
      },
    });

    return { item, created: true };
  }

  /**
   * Items matching the filters, capped, newest first unless asked otherwise.
   *
   * `after` means "seq greater than" in both directions, but it only *pages*
   * ascending: reading newest-first, a caller who passes back the highest
   * `seq` it saw gets what has since arrived, which is the right answer for
   * "what is new" and no answer at all for "what did I miss". Ascending is the
   * replay the SSE stream cannot provide, so a tab opened tomorrow can walk
   * forward through what a tab open today saw live.
   */
  list(opts: NotificationListOptions = {}): Notification[] {
    return this.listWithUnread(opts).items;
  }

  /**
   * {@link list}'s page, the whole inbox's {@link unreadCount}, and how many
   * unread items the filters match on every page, from one read of the day
   * files. `notifications__list` answers with all three.
   */
  listWithUnread(opts: NotificationListOptions = {}): {
    items: Notification[];
    unread: number;
    unreadMatching: number;
    hasMore: boolean;
  } {
    const limit = clampLimit(opts.limit);
    const all = this.#loadAll();
    if (opts.order !== "asc") all.reverse();
    const items: Notification[] = [];
    let unread = 0;
    let unreadMatching = 0;
    let hasMore = false;
    for (const item of all) {
      if (!item.readAt) unread++;
      if (!matchesFilters(item, opts)) continue;
      if (!item.readAt) unreadMatching++;
      if (!inWindow(item, opts)) continue;
      if (items.length < limit) items.push(item);
      else hasMore = true;
    }
    return { items, unread, unreadMatching, hasMore };
  }

  /**
   * How many items nobody has marked read, across the whole inbox. A page is
   * capped, so a count taken from one would stop at the page size.
   */
  unreadCount(): number {
    return this.#loadAll().reduce((n, item) => (item.readAt ? n : n + 1), 0);
  }

  /** One item by its `(source, eventId)` identity, or `undefined`. */
  get(source: string, eventId: string): Notification | undefined {
    return this.#find(source, eventId);
  }

  /**
   * Mark items read, returning the ones that changed.
   *
   * A ref naming nothing in this workspace is skipped — including one that is
   * real in a *different* workspace, which this store cannot see and therefore
   * cannot mark. The wall holds structurally here rather than as a check.
   *
   * `readBy` names the member who marked it. Read state is shared across the
   * workspace (see {@link Notification.readAt}), so this is a record of who
   * cleared a shared queue, not a per-member flag: a second member marking an
   * item that is already read changes nothing and is reported as skipped.
   */
  markRead(refs: readonly NotificationRef[], readBy?: string): Notification[] {
    const wanted = new Set(refs.map((ref) => refKey(ref.source, ref.eventId)));
    if (wanted.size === 0) return [];
    return this.#markWhere(
      (item) => wanted.has(refKey(item.source, item.envelope.eventId)),
      readBy,
    );
  }

  /**
   * Mark every unread item these filters match read, up to `through`,
   * returning the ones that changed. One pass over the day files and one
   * announcement, however many items that is.
   */
  markMatchingRead({ through, ...filters }: NotificationMatch, readBy?: string): Notification[] {
    return this.#markWhere((item) => item.seq <= through && matchesFilters(item, filters), readBy);
  }

  /**
   * Reads every day file before rewriting any, so one that cannot be read
   * marks nothing. A rewrite can still fail after earlier days are on disk;
   * those are announced before the error leaves, because they are read now for
   * every member whatever the caller is told.
   */
  #markWhere(wanted: (item: Notification) => boolean, readBy?: string): Notification[] {
    const readAt = new Date().toISOString();
    const rewrites: Array<{ day: string; items: Notification[]; marked: Notification[] }> = [];
    // Counted on the way through every day file, so the announcement after
    // needs no second read.
    let unread = 0;

    for (const day of this.#dayFiles()) {
      const items = this.#readDayFile(day);
      const open = items.filter((item) => !item.readAt);
      unread += open.length;
      const marked = open.filter(wanted);
      for (const item of marked) {
        item.readAt = readAt;
        if (readBy) item.readBy = readBy;
      }
      if (marked.length > 0) rewrites.push({ day, items, marked });
    }

    const changed: Notification[] = [];
    try {
      for (const { day, items, marked } of rewrites) {
        this.#rewriteDayFile(day, items);
        changed.push(...marked);
      }
    } finally {
      this.#announceRead(changed, unread - changed.length);
    }
    return changed;
  }

  /**
   * Write delivery-ledger rows onto one item, replacing any row with the same
   * identity — `(routeId, target, index)`, the slot in the route's `deliver`
   * list rather than the name it points at. One route may name a tool twice
   * with different arguments, and those are two deliveries that fail
   * independently.
   *
   * Through the store rather than beside it, so `notifications__list` and the
   * SSE consumers read one record: a ledger held anywhere else would be a
   * second answer to "what happened to this item" that the browser never sees.
   *
   * Returns the updated item, or `undefined` when the ref names nothing here —
   * an item pruned mid-retry is the ordinary way that happens, and a delivery
   * loop asking about it gets an answer rather than an exception.
   */
  recordDeliveries(
    ref: NotificationRef,
    rows: readonly DeliveryRecord[],
  ): Notification | undefined {
    if (rows.length === 0) return this.#find(ref.source, ref.eventId);
    for (const day of this.#dayFiles()) {
      const items = this.#readDayFile(day);
      const item = items.find(
        (candidate) =>
          candidate.source === ref.source && candidate.envelope.eventId === ref.eventId,
      );
      if (!item) continue;
      const merged = [...(item.deliveries ?? [])];
      for (const row of rows) {
        // `?? 0` on both sides, not one: a stored record is an untrusted input
        // again by the time it is read back, and a row missing its slot must
        // compare the same way here as it does where the retry index is
        // rebuilt — otherwise one reader treats it as slot 0 and the other
        // appends a duplicate beside it.
        const at = merged.findIndex(
          (old) =>
            old.routeId === row.routeId &&
            old.target === row.target &&
            (old.index ?? 0) === (row.index ?? 0),
        );
        if (at === -1) merged.push(row);
        else merged[at] = row;
      }
      item.deliveries = merged;
      this.#rewriteDayFile(day, items);
      return item;
    }
    return undefined;
  }

  /**
   * Every ledger row that has not reached a terminal outcome, with the item it
   * belongs to.
   *
   * The whole of restart recovery: delivery state lives on the ledger and
   * nowhere else, so a runtime that comes up mid-delivery finds its outstanding
   * work by reading what it already wrote. A row that reached any terminal
   * outcome is not returned, which is what makes "nothing already delivered is
   * re-sent" a property of the data rather than of a guard.
   *
   * Two outcomes are non-terminal and they mean different things to the caller:
   * `pending` is a tool target owed another attempt, and `deferred` is an agent
   * target inside a debounce window that lives only in the memory of the
   * process that opened it. The dispatcher resumes the first and closes out the
   * second.
   */
  pendingDeliveries(): Array<{ item: Notification; row: DeliveryRecord }> {
    const out: Array<{ item: Notification; row: DeliveryRecord }> = [];
    for (const item of this.#loadAll()) {
      for (const row of item.deliveries ?? []) {
        if (row.outcome === "pending" || row.outcome === "deferred") out.push({ item, row });
      }
    }
    return out;
  }

  /** Delete day files past the retention window. Best-effort. */
  prune(): void {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - this.#retentionDays);
    const cutoffDay = cutoff.toISOString().slice(0, 10);
    for (const day of this.#dayFiles()) {
      if (day >= cutoffDay) continue;
      try {
        unlinkSync(this.#dayFile(day));
      } catch {
        // Best-effort — a file we cannot remove is retried on the next append.
      }
    }
  }

  // -- internals ---------------------------------------------------------

  /**
   * `notification.read`, after the rewrite. Read state is shared across the
   * workspace, so every member's count moves; the frame carries the count
   * `markRead` took on its way through, so nobody re-reads to learn it. A
   * mark that changed nothing says nothing.
   */
  #announceRead(changed: readonly Notification[], unread: number): void {
    if (changed.length === 0) return;
    this.#eventSink.emit({
      type: "notification.read",
      data: {
        workspaceId: this.#wsId,
        ids: changed.map((item) => notificationId(item)),
        unread,
      },
    });
  }

  #dayFile(day: string): string {
    return join(this.#dir, `${day}.jsonl`);
  }

  /** Retained day keys (`YYYY-MM-DD`), oldest first. */
  #dayFiles(): string[] {
    let entries: string[];
    try {
      entries = readdirSync(this.#dir);
    } catch {
      return [];
    }
    const days: string[] = [];
    for (const name of entries) {
      const match = DAY_FILE_RE.exec(name);
      if (match) days.push(match[1]!);
    }
    return days.sort();
  }

  #readDayFile(day: string): Notification[] {
    const path = this.#dayFile(day);
    if (!existsSync(path)) return [];
    const content = readFileSync(path, "utf-8").trimEnd();
    if (!content) return [];
    const items: Notification[] = [];
    for (const line of content.split("\n")) {
      try {
        const parsed = JSON.parse(line) as Notification;
        // A stored record is an untrusted input again by the time it is read
        // back. A line missing the coordinates every read keys on is not one.
        if (typeof parsed?.source !== "string" || typeof parsed?.seq !== "number") continue;
        if (typeof parsed.envelope?.eventId !== "string") continue;
        items.push(parsed);
      } catch {
        log.debug("notify", `[notifications] skipping malformed line in ${path}`);
      }
    }
    return items;
  }

  #rewriteDayFile(day: string, items: Notification[]): void {
    const path = this.#dayFile(day);
    const body = items.map((item) => JSON.stringify(item)).join("\n");
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, body.length > 0 ? `${body}\n` : "");
    renameSync(tmp, path);
  }

  /** Every retained item, ascending by `seq`. */
  #loadAll(): Notification[] {
    const items: Notification[] = [];
    for (const day of this.#dayFiles()) items.push(...this.#readDayFile(day));
    return items.sort((a, b) => a.seq - b.seq);
  }

  #find(source: string, eventId: string): Notification | undefined {
    for (const day of this.#dayFiles()) {
      for (const item of this.#readDayFile(day)) {
        if (item.source === source && item.envelope.eventId === eventId) return item;
      }
    }
    return undefined;
  }

  /**
   * The next `seq` for this workspace.
   *
   * Derived from what is on disk rather than from a counter file: a counter is
   * a second name for a number the records already carry, and it drifts
   * exactly when it matters (a partial write, a restore). Scanning the newest
   * non-empty day file finds the maximum in one read, because `seq` and
   * `receivedAt` advance together.
   */
  #nextSeq(): number {
    const days = this.#dayFiles();
    for (let i = days.length - 1; i >= 0; i--) {
      const items = this.#readDayFile(days[i]!);
      if (items.length === 0) continue;
      let max = 0;
      for (const item of items) if (item.seq > max) max = item.seq;
      return max + 1;
    }
    return 1;
  }
}

/**
 * Dedupe key for one `(source, eventId)` pair.
 *
 * Encoded rather than concatenated with a separator: an `eventId` is a
 * server-chosen string, so any separator picked here is one a server can put
 * inside an id to make two different pairs share a key.
 */
function refKey(source: string, eventId: string): string {
  return JSON.stringify([source, eventId]);
}

/** Whether one item survives every narrowing filter a list asked for, on whatever page it falls. */
function matchesFilters(item: Notification, opts: NotificationListOptions): boolean {
  if (opts.unreadOnly && item.readAt) return false;
  if (opts.source && item.source !== opts.source) return false;
  if (opts.since !== undefined && Date.parse(item.envelope.timestamp) < Date.parse(opts.since)) {
    return false;
  }
  if (opts.ids && !opts.ids.includes(notificationId(item))) return false;
  return matchesQuery(item, opts.query) && atLevel(item, opts.level);
}

/** Whether one item is inside the `seq` window a list is paging through. */
function inWindow(item: Notification, opts: NotificationListOptions): boolean {
  if (opts.after !== undefined && item.seq <= opts.after) return false;
  return opts.before === undefined || item.seq < opts.before;
}

function matchesQuery(item: Notification, query: string | undefined): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  const { title } = notificationPresentation(item.envelope);
  return title.toLowerCase().includes(needle) || item.envelope.name.toLowerCase().includes(needle);
}

function atLevel(item: Notification, level: NotificationLevel | undefined): boolean {
  if (!level) return true;
  const rank = NOTIFICATION_LEVEL_RANK[notificationPresentation(item.envelope).level];
  return rank >= NOTIFICATION_LEVEL_RANK[level];
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return NOTIFICATION_LIST_DEFAULT_LIMIT;
  return Math.max(1, Math.min(NOTIFICATION_LIST_MAX_LIMIT, Math.floor(limit)));
}
