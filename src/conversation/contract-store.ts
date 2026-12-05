/**
 * The runtime's conversation store: the conversations contract
 * (`ai.nimblebrain.conversations`), called on the server the operator's plugins
 * bind to it. It is the one way the kernel reads and writes a conversation.
 *
 * Turns, history reconstruction, compaction and titles run on the
 * {@link ConversationEventStore} it hands out. Every operation is a call to the
 * bound server under the kernel's own (`host`) principal: records through the
 * private tools (`create`, `append_events`, `events`, `delete`,
 * `delete_workspace`), and the projections a public tool already answers (`get`
 * for a conversation's metadata, `list`, `update`).
 *
 * - **Writes are queued per conversation and sent in batches.** A queue is
 *   keyed by the conversation's scope and id ({@link conversationKey}), so a
 *   batch is only ever sent under the scope its events were written in. The engine
 *   emits events synchronously while it streams; each lands in its
 *   conversation's queue, and the events that arrive while one
 *   `append_events` is in flight go together in the next, in order. The queue
 *   is shared by every store this factory hands out, so a store opened for the
 *   next turn reads what the last one wrote.
 * - **A read waits for its conversation's queued writes**, so the runtime reads
 *   what it wrote.
 * - **The host decides that a workspace exists.** The contract trusts the
 *   workspace the host stamps, so `create` runs only after the kernel's own
 *   workspace check. A workspace purge waits for every `create` already past
 *   that check, so none lands after the purge.
 * - **A write settles with the batch that carried it.** Every caller whose
 *   events were in a failed batch is rejected with its error; one the caller
 *   does not await is logged.
 * - **Every append names the `expectedSeq` it was built on**, so it lands at most
 *   once and only where its writer meant it to. The kernel keeps each
 *   conversation's last `seq` (from `create`'s and each append's answer; read
 *   with `events` when it has none). A `seq_conflict` (another write landed
 *   first: a title, another replica) or an answer that never came (the batch
 *   may have landed) is resolved by reading the events after `expectedSeq`: the
 *   batch is there, at `expectedSeq + 1` onward, and is done; or it is not, and
 *   is sent again on the conversation's current last `seq`
 *   ({@link APPEND_ATTEMPTS} sends at most). A contract error that writes
 *   nothing fails the batch at once.
 * - **A failed batch closes its conversation's queue.** Every later write to
 *   that conversation is refused with the same error, so no event lands after
 *   a gap its writer believes was filled. A completed read of the conversation
 *   (`load`, `readEvents`, `history`), which shows what was stored, opens it
 *   again.
 * - **The kernel keeps each conversation's model.** The contract takes none:
 *   the binding is the conversation's first event (`ai.nimblebrain.model.bound`,
 *   the kernel's own reverse-DNS type, which the contract's vocabulary never
 *   takes), written by the `create` call itself, so no conversation exists
 *   without it. `load` reads it back from `seq` 1 once per conversation: the
 *   binding is cached by scope and id, set when one is written and dropped when
 *   the conversation is deleted, so a `load` or a REST `get` adds no `events`
 *   call after the first. The binding is an event, so it is activity:
 *   `updatedAt` is its `ts` (the kernel's clock as it sends `create`) until a
 *   turn writes more.
 * - **Host facts are the kernel's to add.** The contract's outputs name no
 *   owner, workspace, bound model or liveness; the REST door adds `active`
 *   to a relayed `list` and `model` and `pending` to a relayed `get`
 *   ({@link withRestHostFacts}).
 * - **A conversation the server cannot read is `ConversationCorruptedError`.**
 *   The contract's `conversation_corrupted` answers a private tool; the public
 *   `get` answers such a conversation as absent, so a miss on `get` asks
 *   `events`, which tells a corrupted conversation from an absent one.
 */

import type { EngineEvent, ToolResult } from "../engine/types.ts";
import { reconstructMessages } from "../history/event-reconstructor.ts";
import { log } from "../observability/log.ts";
import {
  AnswerInvalidError,
  ContractToolError,
  refuseAnswer,
} from "../plugins/contract-answers.ts";
import { ConversationCorruptedError } from "../runtime/errors.ts";
import { assertNoBinaryPayloads } from "./binary-guard.ts";
import { conversationEventOf, messageEvents } from "./events.ts";
import { type DecisionLog, SeqConflict } from "./tool-decision.ts";
import {
  type Conversation,
  type ConversationAccessContext,
  type ConversationEvent,
  type ConversationEventStore,
  type ConversationListResult,
  type ConversationPatch,
  type ConversationSummary,
  type CreateConversationOptions,
  isStorableEventType,
  KERNEL_EVENT_PREFIX,
  type ListOptions,
  MODEL_BOUND,
  type ModelBoundEvent,
  type RunDoneEvent,
  type StoredMessage,
} from "./types.ts";

/** The conversations contract's permanent name: what the kernel asks its plugins' bindings for. */
export const CONVERSATIONS_CONTRACT = "ai.nimblebrain.conversations";

/** The workspace and owner a call is walled to. */
export interface ContractScope {
  workspaceId: string;
  ownerId: string;
}

/**
 * The key of a conversation's per-conversation state: its scope and its id. A
 * conversation id is unique within its workspace (CONTRACT.md §4), but every
 * call is walled to one owner too, so a map, queue, lock or bus holding state
 * for one conversation is keyed by the scope a call is made in and the id,
 * never by the id alone.
 */
export function conversationKey(scope: ContractScope, conversationId: string): string {
  return JSON.stringify([scope.workspaceId, scope.ownerId, conversationId]);
}

/**
 * One call to the bound server as the host. Resolves to the tool's
 * `structuredContent`; rejects with an error whose `code` is the contract's on
 * a tool error. `signal` cancels it (`BoundServer.call`).
 */
export type ContractCall = (
  tool: string,
  args: Record<string, unknown>,
  scope: ContractScope,
  opts?: { signal?: AbortSignal },
) => Promise<Record<string, unknown>>;

/** What the host knows of one conversation and the contract does not say. */
export interface ConversationHostFacts {
  /** The model the kernel bound the conversation to. */
  model: string;
  /** Whether a turn is running for it now. */
  active: boolean;
}

/**
 * A relayed public `list` or `get` result with the host's facts added, for the
 * kernel's own REST door (the web shell and the apps it hosts). The contract's
 * outputs carry no host fact (CONTRACT.md §4), so the kernel adds them in its
 * own answer: each `list` row's `active`; and `get`'s `metadata.model` and,
 * on the open trailing run's message, `pending` while a turn runs for it or
 * `stopReason: "interrupted"` when none does (its writer stopped). The open
 * run's message is the one assistant message with no `stopReason`: every ended
 * run's carries one (CONTRACT.md §4, Messages), and an open run is the
 * conversation's last. The text content is rendered again from the result, so
 * it reads as the structured one does. Any other result is returned unchanged.
 */
export async function withRestHostFacts(
  toolName: string,
  result: ToolResult,
  facts: {
    isActive: (conversationId: string) => boolean;
    of: (conversationId: string) => Promise<ConversationHostFacts | null>;
  },
): Promise<ToolResult> {
  const out = result.structuredContent;
  if (result.isError || !out) return result;
  let added: Record<string, unknown> | null = null;
  if (toolName === "list" && Array.isArray(out.conversations)) {
    const conversations = out.conversations.map((row: unknown) => {
      const id = (row as { id?: unknown } | null)?.id;
      return typeof id === "string" ? { ...(row as object), active: facts.isActive(id) } : row;
    });
    added = { ...out, conversations };
  } else if (toolName === "get" && out.metadata && typeof out.metadata === "object") {
    const id = (out.metadata as { id?: unknown }).id;
    const known = typeof id === "string" ? await facts.of(id) : null;
    if (known) added = withGetFacts(out, known);
  }
  if (!added) return result;
  return {
    ...result,
    structuredContent: added,
    content: [{ type: "text", text: JSON.stringify(added, null, 2) }],
  };
}

function withGetFacts(
  out: Record<string, unknown>,
  facts: ConversationHostFacts,
): Record<string, unknown> {
  const metadata = { ...(out.metadata as object), model: facts.model };
  const messages = Array.isArray(out.messages) ? [...out.messages] : [];
  const last = messages[messages.length - 1] as Record<string, unknown> | undefined;
  if (last?.role === "assistant" && last.stopReason === undefined) {
    messages[messages.length - 1] = facts.active
      ? { ...last, pending: true }
      : { ...last, stopReason: "interrupted" };
  }
  return { ...out, metadata, ...(Array.isArray(out.messages) ? { messages } : {}) };
}

/** One stored event as an `events` page carries it. */
type EventRow = { seq: number; event: ConversationEvent };

/** The largest page `events` serves. */
const EVENTS_PAGE = 5000;
/** The page a tail read steps back by. */
const TAIL_PAGE = 200;
/** The most conversations whose binding, and whose last `seq`, the kernel keeps in memory. */
const BINDINGS_MAX = 10_000;
/** The most times one batch is sent: the first try and the retries a conflict or a lost answer earns. */
export const APPEND_ATTEMPTS = 3;
/**
 * Whether an append's failure says the batch wrote nothing, so it fails at once: any contract
 * error except `seq_conflict`, since a failed call writes nothing (CONTRACT.md §6), and a
 * conflict is resolved by reading instead. An answer the kernel refused
 * (`answer_invalid`) and a failure that is no contract error (a closed connection, a
 * timeout) are answers that never came: the batch may have landed.
 */
function wroteNothing(err: unknown): boolean {
  return (
    err instanceof ContractToolError &&
    !(err instanceof AnswerInvalidError) &&
    err.code !== "seq_conflict"
  );
}

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A JSON value with every object's keys in order, so two that differ only in key order are equal. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
  );
}

/** Whether a stored event is the one written: equal as JSON, keys in any order (CONTRACT.md §4). */
function sameEvent(stored: unknown, written: unknown): boolean {
  return (
    JSON.stringify(canonical(stored)) ===
    JSON.stringify(canonical(JSON.parse(JSON.stringify(written))))
  );
}

/**
 * The contract's `get` metadata (or `create`'s conversation) as the runtime's
 * {@link Conversation}: the call was walled to `scope`, so its owner and
 * workspace are the scope's, and its model is the kernel's binding.
 */
function conversationOf(
  m: Record<string, unknown>,
  scope: ContractScope,
  model: string,
): Conversation {
  return {
    id: String(m.id),
    createdAt: String(m.createdAt),
    updatedAt: String(m.updatedAt),
    title: typeof m.title === "string" ? m.title : null,
    model,
    lastModel: typeof m.lastModel === "string" ? m.lastModel : null,
    ownerId: scope.ownerId,
    workspaceId: scope.workspaceId,
  };
}

/** The contract's `list` arguments for the runtime's list options. */
function listArgs(options: ListOptions | undefined): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (options?.limit !== undefined) args.limit = options.limit;
  if (options?.cursor) args.cursor = options.cursor;
  if (options?.search) args.search = options.search;
  if (options?.sortBy) args.sortBy = options.sortBy === "createdAt" ? "created" : "updated";
  return args;
}

/** A row of the contract's `list`, as the runtime's summary. */
function summaryOf(r: Record<string, unknown>, scope: ContractScope): ConversationSummary {
  return {
    id: String(r.id),
    createdAt: String(r.createdAt),
    updatedAt: String(r.updatedAt),
    title: typeof r.title === "string" ? r.title : null,
    messageCount: Number(r.messageCount ?? 0),
    preview: String(r.preview ?? ""),
    totalInputTokens: Number(r.totalInputTokens ?? 0),
    totalOutputTokens: Number(r.totalOutputTokens ?? 0),
    ownerId: scope.ownerId,
    workspaceId: scope.workspaceId,
  };
}

/** Events queued for one conversation, and the callers waiting on the batch that carries them. */
interface WriteQueue {
  scope: ContractScope;
  pending: ConversationEvent[];
  waiters: Array<PromiseWithResolvers<void>>;
  /** Settles after every batch queued so far; never rejects. */
  tail: Promise<void>;
  /**
   * Why a batch failed. While set the queue is closed: every write after it is
   * refused with this error, so nothing lands after a gap a caller believes
   * was filled. A completed read of the conversation clears it.
   */
  failed?: unknown;
}

export interface ContractConversationsOptions {
  /**
   * Throws when the kernel's workspace is gone. Called before every `create`,
   * the one call that makes storage in the plugin.
   */
  assertWorkspace: (scope: ContractScope) => void;
  /** Logging verbosity: "debug" persists full request data, as the filesystem store does. */
  logLevel?: "normal" | "debug";
  /**
   * The model of a conversation with no binding event (one whose binding
   * append failed after `create`) that never ran a model either.
   */
  fallbackModel?: () => string;
}

export interface ContractConversations {
  /**
   * The store for one owner's conversations in one workspace. `onMutate` fires on every
   * write. `signal` (a chat turn's) cancels the store's reads; never its writes, which
   * record the turn, its cancel included, and are bounded by their deadline.
   */
  forScope(
    scope: ContractScope,
    onMutate?: () => void,
    signal?: AbortSignal,
  ): ConversationEventStore;
  /** What deciding a waiting tool call reads and writes of a conversation (ADR-0079). */
  decisionLog(scope: ContractScope, id: string): DecisionLog;
  /** Whether `id` is one of the scope's conversations. */
  has(scope: ContractScope, id: string): Promise<boolean>;
  /** The host's facts of one of the scope's conversations, but liveness; null when absent. */
  hostFacts(
    scope: ContractScope,
    id: string,
  ): Promise<Omit<ConversationHostFacts, "active"> | null>;
  /**
   * Settle what this process still sends for a workspace: the creates already
   * past the workspace check, and every queued write. A purge calls it before
   * the contract's `delete_workspace`, once the workspace is deleted, so no
   * new `create` passes the check.
   */
  settle(workspaceId: string): Promise<void>;
  /** Settle every queued write. */
  flush(): Promise<void>;
}

/** An open run: its id and its `run.start`'s `ts`. */
interface OpenRun {
  runId: string;
  startTs: string;
}

/**
 * Walk one page of events back from its end, recording the runs that ended.
 * Answers the last run when it is open, null when it ended or a user message
 * follows it, and undefined when the page holds no boundary.
 */
function lastRunIn(
  rows: Array<{ event: ConversationEvent }>,
  ended: Set<string>,
): OpenRun | null | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const e = rows[i]?.event;
    if (e?.type === "run.done" || e?.type === "run.error") ended.add(e.runId);
    else if (e?.type === "run.start") {
      return ended.has(e.runId) ? null : { runId: e.runId, startTs: e.ts };
    } else if (e?.type === "user.message") return null;
  }
  return undefined;
}

/** The binding a conversation's first event records, or null when it records none. */
function bindingOf(page: Record<string, unknown>): string | null {
  const first = (page.events as Array<{ seq: number; event: ConversationEvent }> | undefined)?.[0];
  return first?.seq === 1 &&
    first.event.type === MODEL_BOUND &&
    typeof first.event.model === "string"
    ? first.event.model
    : null;
}

export function createContractConversations(
  serverCall: ContractCall,
  opts: ContractConversationsOptions,
): ContractConversations {
  const debug = opts.logLevel === "debug";

  /** One call to the server; a conversation it cannot read throws {@link ConversationCorruptedError}. */
  async function call(
    tool: string,
    args: Record<string, unknown>,
    scope: ContractScope,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      return await serverCall(tool, args, scope, signal ? { signal } : undefined);
    } catch (err) {
      if (codeOf(err) !== "conversation_corrupted") throw err;
      throw new ConversationCorruptedError(
        String(args.id ?? ""),
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const { assertWorkspace } = opts;
  const queues = new Map<string, WriteQueue>();
  /**
   * Each conversation's binding as read from `seq` 1 (null: it has none), by
   * {@link conversationKey}. Set when a binding is written, dropped when its
   * conversation or workspace is deleted; the oldest entry goes past
   * {@link BINDINGS_MAX}.
   */
  const bindings = new Map<string, string | null>();
  function remember(key: string, model: string | null): void {
    bindings.delete(key);
    bindings.set(key, model);
    if (bindings.size > BINDINGS_MAX) bindings.delete(bindings.keys().next().value as string);
  }
  /**
   * Each conversation's last `seq` as this process last wrote it, by
   * {@link conversationKey}: the `expectedSeq` its next append names. Set from
   * `create`'s and each append's answer; dropped on a failed append, a delete
   * and a purge, and read again with `events` when absent.
   */
  const seqs = new Map<string, number>();
  function rememberSeq(key: string, seq: number): void {
    seqs.delete(key);
    seqs.set(key, seq);
    if (seqs.size > BINDINGS_MAX) seqs.delete(seqs.keys().next().value as string);
  }
  /** Every `create` past the workspace check and not yet answered, with its workspace. */
  const creating = new Set<{ workspaceId: string; done: Promise<unknown> }>();

  /**
   * Send what is pending for one conversation as one batch, and settle every
   * caller waiting on it with the batch's outcome. A failed batch closes the
   * queue: what was queued behind it is refused with the same error.
   */
  async function drain(id: string, q: WriteQueue): Promise<void> {
    const events = q.pending.splice(0);
    const waiters = q.waiters.splice(0);
    if (waiters.length === 0) return;
    if (q.failed === undefined) {
      try {
        await appendOnce(q.scope, id, events);
      } catch (err) {
        q.failed = err;
      }
    }
    for (const w of waiters) {
      if (q.failed === undefined) w.resolve();
      else w.reject(q.failed);
    }
  }

  /** The conversation's last `seq` as the server holds it now. */
  async function lastSeqOf(scope: ContractScope, id: string): Promise<number> {
    return Number((await call("events", { id, limit: 1 }, scope)).lastSeq ?? 0);
  }

  /**
   * Whether `events` are stored right after `expectedSeq`, in order: the batch an append
   * guarded by `expectedSeq` sent landed. An append so guarded can land nowhere else.
   */
  async function landedAt(
    scope: ContractScope,
    id: string,
    expectedSeq: number,
    events: ConversationEvent[],
  ): Promise<boolean> {
    if (events.length === 0) return true;
    const rows = await eventsIn(scope, id, expectedSeq, expectedSeq + events.length);
    return (
      rows.length === events.length &&
      rows.every((row, i) => row.seq === expectedSeq + i + 1 && sameEvent(row.event, events[i]))
    );
  }

  /**
   * Append one batch exactly once, on the conversation's last `seq` (the contract's
   * `expectedSeq`). A `seq_conflict`, or an error that is no contract answer (the batch may
   * have landed), is resolved by {@link landedAt}: landed is done; not landed is sent again on
   * the current last `seq`, at most {@link APPEND_ATTEMPTS} sends in all. Any other contract
   * error wrote nothing and fails the batch.
   */
  async function appendOnce(
    scope: ContractScope,
    id: string,
    events: ConversationEvent[],
  ): Promise<void> {
    const key = conversationKey(scope, id);
    let expectedSeq = seqs.get(key) ?? (await lastSeqOf(scope, id));
    for (let attempt = 1; ; attempt++) {
      let failure: unknown;
      try {
        const out = await call("append_events", { id, events, expectedSeq }, scope);
        rememberSeq(key, Number(out.lastSeq));
        return;
      } catch (err) {
        seqs.delete(key);
        failure = err;
      }
      const next = await afterFailedAppend(scope, id, expectedSeq, events, failure, attempt);
      if (next === "landed") {
        rememberSeq(key, expectedSeq + events.length);
        return;
      }
      expectedSeq = next;
    }
  }

  /**
   * What a failed append on `expectedSeq` leaves to do: nothing when its batch landed after
   * all, else the last `seq`, read before the batch was looked for, to send it on again. Throws `err` when the batch wrote nothing
   * and says so, or when it did not land and `attempt` was the last.
   */
  async function afterFailedAppend(
    scope: ContractScope,
    id: string,
    expectedSeq: number,
    events: ConversationEvent[],
    err: unknown,
    attempt: number,
  ): Promise<number | "landed"> {
    if (wroteNothing(err)) throw err;
    // The last seq is read before the batch is looked for, and the batch is sent again only
    // on that seq: a send whose commit is late lands only while the last seq is still
    // `expectedSeq`, so once this read is past it that send can no longer land, and a commit
    // between the two reads is found by the second. Read in the other order, a commit
    // between them would be missed and the batch sent again on a seq past it, storing it twice.
    const current = await lastSeqOf(scope, id);
    if (await landedAt(scope, id, expectedSeq, events)) return "landed";
    if (attempt >= APPEND_ATTEMPTS) throw err;
    return current;
  }

  /**
   * Queue events for a conversation. Settles with the outcome of the batch that
   * carries them: every caller in a failed batch rejects with its error, and so
   * does every write queued after it until a read clears the queue.
   */
  function enqueue(scope: ContractScope, id: string, events: ConversationEvent[]): Promise<void> {
    for (const e of events) {
      // Unprefixed names are the contract vocabulary's (CONTRACT.md §4).
      if (!isStorableEventType(e.type)) {
        return Promise.reject(
          new Error(`event type "${e.type}" is neither the contract's nor ${KERNEL_EVENT_PREFIX}*`),
        );
      }
      assertNoBinaryPayloads(e, `event(${e.type})`);
    }
    const key = conversationKey(scope, id);
    // A binding written here is read from seq 1 again, never from the cache.
    if (events.some((e) => e.type === MODEL_BOUND)) bindings.delete(key);
    let q = queues.get(key);
    if (!q) {
      q = { scope, pending: [], waiters: [], tail: Promise.resolve() };
      queues.set(key, q);
    }
    const queue = q;
    if (queue.failed !== undefined) return Promise.reject(queue.failed);
    const waiter = Promise.withResolvers<void>();
    queue.pending.push(...events);
    queue.waiters.push(waiter);
    queue.tail = queue.tail.then(() => drain(id, queue));
    void queue.tail.then(() => {
      const idle = queue.waiters.length === 0 && queue.failed === undefined;
      if (queues.get(key) === queue && idle) queues.delete(key);
    });
    return waiter.promise;
  }

  /** Settle one conversation's queued writes. */
  async function settled(scope: ContractScope, id: string): Promise<void> {
    await queues.get(conversationKey(scope, id))?.tail;
  }

  /**
   * A read of the conversation completed after its writes settled: the caller
   * now sees what was stored, so a closed queue opens again.
   */
  function reconciled(scope: ContractScope, id: string): void {
    const key = conversationKey(scope, id);
    const q = queues.get(key);
    if (q?.failed !== undefined && q.waiters.length === 0) queues.delete(key);
  }

  function logFailed(id: string) {
    return (err: unknown) =>
      log.error("[conversations] a queued write failed", {
        conversationId: id,
        error: err instanceof Error ? err.message : String(err),
      });
  }

  /**
   * The model a conversation is bound to: its binding event, else the last
   * model it ran on, else the instance's fallback. The binding is read from
   * `seq` 1 once, then from the cache.
   */
  async function boundModel(
    scope: ContractScope,
    id: string,
    lastModel: string | null,
    signal?: AbortSignal,
  ): Promise<string> {
    const key = conversationKey(scope, id);
    let binding = bindings.get(key);
    if (binding === undefined) {
      binding = bindingOf(await call("events", { id, limit: 1 }, scope, signal));
      remember(key, binding);
    }
    return binding ?? lastModel ?? opts.fallbackModel?.() ?? "";
  }

  async function load(
    scope: ContractScope,
    id: string,
    signal?: AbortSignal,
  ): Promise<Conversation | null> {
    await settled(scope, id);
    try {
      const out = await call("get", { id, expand: "metadata" }, scope, signal);
      const meta = out.metadata as Record<string, unknown>;
      const lastModel = typeof meta.lastModel === "string" ? meta.lastModel : null;
      const model = await boundModel(scope, id, lastModel, signal);
      reconciled(scope, id);
      return conversationOf(meta, scope, model);
    } catch (err) {
      if (codeOf(err) !== "conversation_not_found") throw err;
      // The public `get` answers a corrupted conversation as absent; `events`
      // tells the two apart, and throws for a corrupted one.
      await call("events", { id, limit: 1 }, scope, signal);
      reconciled(scope, id);
      return null;
    }
  }

  /**
   * Every event after `afterSeq` through `throughSeq` (by default the first
   * page's `lastSeq`, a snapshot). A page may answer fewer than its limit to
   * bound its size, so a short page is not the end: only an empty page or one
   * that reaches the bound is. Seqs must run consecutively from `afterSeq + 1`;
   * a page that repeats, goes back or skips fails the read (`answer_invalid`), so
   * every page advances and the read ends.
   */
  async function eventsIn(
    scope: ContractScope,
    id: string,
    afterSeq: number,
    throughSeq?: number,
    limit = EVENTS_PAGE,
    signal?: AbortSignal,
  ): Promise<EventRow[]> {
    const out: EventRow[] = [];
    let through = throughSeq;
    for (;;) {
      const page = await call(
        "events",
        { id, afterSeq, limit, ...(through !== undefined ? { throughSeq: through } : {}) },
        scope,
        signal,
      );
      const rows = page.events as EventRow[];
      through ??= page.lastSeq as number;
      const gap = rows.findIndex((row, i) => row.seq !== afterSeq + 1 + i);
      if (gap !== -1) {
        throw refuseAnswer(
          CONVERSATIONS_CONTRACT,
          "events",
          `seq ${rows[gap]?.seq} where ${afterSeq + 1 + gap} is next`,
        );
      }
      out.push(...rows);
      const last = rows[rows.length - 1];
      if (!last || last.seq >= through) return out;
      afterSeq = last.seq;
    }
  }

  async function readEvents(
    scope: ContractScope,
    id: string,
    signal?: AbortSignal,
  ): Promise<ConversationEvent[]> {
    await settled(scope, id);
    const rows = await eventsIn(scope, id, 0, undefined, EVENTS_PAGE, signal);
    reconciled(scope, id);
    return rows.map((row) => row.event);
  }

  /**
   * The id of the conversation's last run when it has a start and no end, read
   * from the tail: pages back from the last event to the last run boundary. A
   * user message after the last run means no run is open.
   */
  async function openTrailingRun(
    scope: ContractScope,
    id: string,
    signal?: AbortSignal,
  ): Promise<OpenRun | null> {
    await settled(scope, id);
    const head = await call("events", { id, limit: 1 }, scope, signal);
    let throughSeq = Number(head.lastSeq ?? 0);
    const ended = new Set<string>();
    while (throughSeq > 0) {
      const afterSeq = Math.max(0, throughSeq - TAIL_PAGE);
      const rows = await eventsIn(scope, id, afterSeq, throughSeq, TAIL_PAGE, signal);
      const found = lastRunIn(rows, ended);
      if (found !== undefined) return found;
      throughSeq = afterSeq;
    }
    return null;
  }

  function forScope(
    scope: ContractScope,
    onMutate?: () => void,
    signal?: AbortSignal,
  ): ConversationEventStore {
    let active: string | null = null;
    const written = <T>(p: Promise<T>): Promise<T> => p.finally(() => onMutate?.());

    const store: ConversationEventStore = {
      setActiveConversation(id) {
        active = id;
      },

      emit(event: EngineEvent) {
        if (!active) return;
        const mapped = conversationEventOf(event, debug);
        if (mapped) store.appendEvent(active, mapped);
      },

      appendEvent(id, event) {
        void written(enqueue(scope, id, [event])).catch(logFailed(id));
      },

      async create(options: CreateConversationOptions) {
        // The plugin trusts the workspace the host stamps, so the host stamps
        // only a live one: a deleted workspace gets no conversation.
        assertWorkspace(scope);
        // The contract takes no model: the kernel keeps the binding as the
        // conversation's first event, written by `create` itself, so no
        // conversation exists without it.
        const bound: ModelBoundEvent = {
          ts: new Date().toISOString(),
          type: MODEL_BOUND,
          model: options.model,
        };
        const args = { ...(options.id ? { id: options.id } : {}), events: [bound] };
        const sent = call("create", args, scope).then((out) => {
          const created = out.conversation as Record<string, unknown>;
          const key = conversationKey(scope, String(created.id));
          remember(key, options.model);
          rememberSeq(key, Number(out.lastSeq));
          return created;
        });
        const entry = { workspaceId: scope.workspaceId, done: sent.catch(() => {}) };
        creating.add(entry);
        const created = await sent.finally(() => creating.delete(entry));
        onMutate?.();
        return conversationOf(created, scope, options.model);
      },

      async load(id: string, access?: ConversationAccessContext) {
        const conversation = await load(scope, id, signal);
        if (!conversation) return null;
        if (access && conversation.ownerId !== access.userId) return null;
        return conversation;
      },

      async append(conversation: Conversation, message: StoredMessage) {
        await written(enqueue(scope, conversation.id, messageEvents(message)));
      },

      readEvents: (id) => readEvents(scope, id, signal),

      async closeInterruptedRun(id, idle) {
        const open = await openTrailingRun(scope, id, signal);
        if (!open || idle?.() === false) return false;
        const end: RunDoneEvent = {
          ts: new Date().toISOString(),
          type: "run.done",
          runId: open.runId,
          stopReason: "interrupted",
          totalMs: 0,
        };
        await written(enqueue(scope, id, [end]));
        return true;
      },

      async history(conversation: Conversation, limit?: number): Promise<StoredMessage[]> {
        const messages = reconstructMessages(await readEvents(scope, conversation.id, signal));
        return limit ? messages.slice(-limit) : messages;
      },

      async list(options?: ListOptions): Promise<ConversationListResult> {
        const out = await call("list", listArgs(options), scope, signal);
        const rows = out.conversations as Array<Record<string, unknown>>;
        return {
          conversations: rows.map((r) => summaryOf(r, scope)),
          nextCursor: (out.nextCursor as string | null) ?? null,
          ...(typeof out.totalCount === "number" ? { totalCount: out.totalCount } : {}),
        };
      },

      async delete(id: string) {
        await settled(scope, id);
        const out = await call("delete", { id }, scope);
        bindings.delete(conversationKey(scope, id));
        seqs.delete(conversationKey(scope, id));
        onMutate?.();
        return out.deleted === true;
      },

      async update(id: string, patch: ConversationPatch) {
        if (patch.title !== undefined) {
          await settled(scope, id);
          try {
            await call("update", { id, title: patch.title }, scope);
          } catch (err) {
            if (codeOf(err) === "conversation_not_found") return null;
            throw err;
          }
          // `update` appended a title event: the next append reads the last seq again.
          seqs.delete(conversationKey(scope, id));
          onMutate?.();
        }
        return load(scope, id);
      },

      flush,
    };
    return store;
  }

  async function flush(): Promise<void> {
    await Promise.all([...queues.values()].map((q) => q.tail));
  }

  function decisionLog(scope: ContractScope, id: string): DecisionLog {
    const key = conversationKey(scope, id);
    return {
      async read() {
        await settled(scope, id);
        const rows = await eventsIn(scope, id, 0);
        return {
          events: rows.map((row) => row.event),
          lastSeq: rows[rows.length - 1]?.seq ?? 0,
        };
      },
      async append(events, expectedSeq) {
        try {
          const out = await call("append_events", { id, events, expectedSeq }, scope);
          rememberSeq(key, Number(out.lastSeq));
        } catch (err) {
          seqs.delete(key);
          // A contract error other than a conflict wrote nothing and would again.
          if (wroteNothing(err)) throw err;
          throw new SeqConflict("the conversation moved, or the answer was lost", { cause: err });
        }
      },
      record: (event) => enqueue(scope, id, [event]),
    };
  }

  return {
    decisionLog,
    forScope,
    has: async (scope, id) => (await load(scope, id)) !== null,
    async hostFacts(scope, id) {
      const conversation = await load(scope, id);
      return conversation ? { model: conversation.model } : null;
    },
    async settle(workspaceId) {
      await Promise.all(
        [...creating].filter((c) => c.workspaceId === workspaceId).map((c) => c.done),
      );
      await flush();
      // The purge that follows deletes every conversation here.
      for (const held of [bindings, seqs]) {
        for (const key of held.keys()) {
          if ((JSON.parse(key) as string[])[0] === workspaceId) held.delete(key);
        }
      }
    },
    flush,
  };
}
