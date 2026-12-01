/**
 * Writes through the store over a bound conversations contract settle with the
 * batch that carried them, and a failed batch closes its conversation's queue
 * until a read shows what was stored. Every append names its `expectedSeq`, so a
 * batch lands once however its answer is lost (`src/conversation/contract-store.ts`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPEND_ATTEMPTS,
  type ContractCall,
  type ContractScope,
  createContractConversations,
} from "../../../src/conversation/contract-store.ts";
import type { Conversation, StoredMessage } from "../../../src/conversation/types.ts";
import { ContractToolError } from "../../../src/plugins/contract-answers.ts";
import { inProcessConversations } from "../../helpers/conversation-store.ts";

const SCOPE = { workspaceId: "ws_a", ownerId: "u_1" };
const CONV: Conversation = {
  id: "conv_0123456789abcdef",
  createdAt: "",
  updatedAt: "",
  title: null,
  model: "m",
  lastModel: null,
  ownerId: "u_1",
};

function userMessage(text: string): StoredMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: "2026-01-01T00:00:00Z" };
}

/** A contract error that wrote nothing, as the bound server throws it. */
function contractError(code: string, message = code): Error {
  return new ContractToolError(code, message);
}

/** A contract whose `append_events` answers from `appendOutcome`, recording every batch. */
function fakeContract(appendOutcome: () => Error | null) {
  const batches: unknown[][] = [];
  const call: ContractCall = async (tool, args) => {
    if (tool === "append_events") {
      batches.push(args.events as unknown[]);
      const err = appendOutcome();
      if (err) throw err;
      return { lastSeq: batches.length };
    }
    if (tool === "events") return { events: [], lastSeq: 0 };
    throw new Error(`unexpected ${tool}`);
  };
  const conversations = createContractConversations(call, { assertWorkspace: () => {} });
  return { batches, store: conversations.forScope(SCOPE) };
}

describe("contract store writes", () => {
  test("every append in a failed batch rejects with the batch's error", async () => {
    const failure = contractError("internal_error", "append failed");
    const { batches, store } = fakeContract(() => failure);
    const results = await Promise.allSettled([
      store.append(CONV, userMessage("one")),
      store.append(CONV, userMessage("two")),
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    for (const r of results) expect((r as PromiseRejectedResult).reason).toBe(failure);
  });

  test("a failed batch refuses later writes until a read, then writes resume", async () => {
    const failure = contractError("internal_error", "append failed");
    let fail = true;
    const { batches, store } = fakeContract(() => (fail ? failure : null));
    await expect(store.append(CONV, userMessage("one"))).rejects.toBe(failure);
    fail = false;
    await expect(store.append(CONV, userMessage("two"))).rejects.toBe(failure);
    expect(batches).toHaveLength(1);

    await store.readEvents(CONV.id);
    await store.append(CONV, userMessage("three"));
    expect(batches).toHaveLength(2);
  });

  test("appends in a batch that lands all resolve", async () => {
    const { batches, store } = fakeContract(() => null);
    const results = await Promise.allSettled([
      store.append(CONV, userMessage("one")),
      store.append(CONV, userMessage("two")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(batches).toHaveLength(1);
  });
});

describe("a conversation id is keyed by its scope", () => {
  // An id is unique within its workspace, so two workspaces may each hold one; the
  // kernel's state is keyed by the scope a call is made in all the same.
  const A: ContractScope = { workspaceId: "ws_aaaaaaaaaaaaaaaa", ownerId: "usr_a" };
  const B: ContractScope = { workspaceId: "ws_bbbbbbbbbbbbbbbb", ownerId: "usr_a" };
  const C: ContractScope = { workspaceId: "ws_aaaaaaaaaaaaaaaa", ownerId: "usr_c" };
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("each scope's batch is sent under its own scope", async () => {
    const sent: Array<{ scope: ContractScope; texts: unknown[] }> = [];
    const call: ContractCall = async (tool, args, scope) => {
      if (tool === "events") return { events: [], lastSeq: 0 };
      if (tool !== "append_events") throw new Error(`unexpected ${tool}`);
      const events = args.events as Array<{ content: Array<{ text: string }> }>;
      sent.push({ scope, texts: events.map((e) => e.content[0]?.text) });
      return { lastSeq: events.length };
    };
    const conversations = createContractConversations(call, { assertWorkspace: () => {} });
    // Queued together, before either batch drains.
    await Promise.all([
      conversations.forScope(A).append(CONV, userMessage("from a")),
      conversations.forScope(B).append(CONV, userMessage("from b")),
      conversations.forScope(C).append(CONV, userMessage("from c")),
    ]);
    expect(sent).toHaveLength(3);
    expect(sent).toContainEqual({ scope: A, texts: ["from a"] });
    expect(sent).toContainEqual({ scope: B, texts: ["from b"] });
    expect(sent).toContainEqual({ scope: C, texts: ["from c"] });
  });

  test("two workspaces appending to one id each land in their own; one workspace holds it once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "contract-store-scopes-"));
    dirs.push(dir);
    const conversations = inProcessConversations(dir);
    const scopes = [A, B];
    const stores = scopes.map((scope) => conversations.forScope(scope));
    for (const [i, store] of stores.entries()) {
      await store.create({ id: CONV.id, model: "m", ownerId: scopes[i]!.ownerId });
    }
    // Another owner in A's workspace cannot take the id.
    const taken = await conversations
      .forScope(C)
      .create({ id: CONV.id, model: "m", ownerId: C.ownerId })
      .catch((err: unknown) => err);
    expect((taken as { code?: string }).code).toBe("conversation_exists");

    await Promise.all(stores.map((store, i) => store.append(CONV, userMessage(`message ${i}`))));

    for (const [i, store] of stores.entries()) {
      const texts = (await store.readEvents(CONV.id))
        .filter((e) => e.type === "user.message")
        .map((e) => (e as { content?: Array<{ text: string }> }).content?.[0]?.text);
      expect(texts).toEqual([`message ${i}`]);
    }
  });
});

describe("settling a workspace for its purge", () => {
  test("waits for a create already past the workspace check", async () => {
    const calls: string[] = [];
    const answer = Promise.withResolvers<void>();
    const call: ContractCall = async (tool) => {
      calls.push(tool);
      if (tool === "create") {
        await answer.promise;
        calls.push("create answered");
        return { conversation: { id: CONV.id, createdAt: "", updatedAt: "" }, lastSeq: 1 };
      }
      throw new Error(`unexpected ${tool}`);
    };
    const conversations = createContractConversations(call, { assertWorkspace: () => {} });
    const created = conversations.forScope(SCOPE).create({ model: "m", ownerId: "u_1" });
    let settled = false;
    const settling = conversations.settle(SCOPE.workspaceId).then(() => {
      settled = true;
    });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    answer.resolve();
    await created;
    await settling;
    expect(calls).toEqual(["create", "create answered"]);
  });
});

/**
 * A conversations server in memory that serves `create`, `events` and `append_events` as
 * the contract says, `expectedSeq` included, with faults a test injects into an append.
 */
function memoryServer() {
  const stored: unknown[] = [];
  const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
  /**
   * What the next append does: answer, land and lose its answer, lose it unlanded, or lose
   * its answer and commit late, guarded by its `expectedSeq`, once the n-th `events` read
   * after it has answered (`late-1`, `late-2`).
   */
  const faults: Array<"lost-after" | "lost-before" | "title-first" | "late-1" | "late-2"> = [];
  let late: { events: unknown[]; expectedSeq: number; afterReads: number } | null = null;
  const call: ContractCall = async (tool, args) => {
    sent.push({ tool, args });
    if (tool === "create") {
      stored.push(...((args.events as unknown[]) ?? []));
      return {
        conversation: { id: CONV.id, createdAt: "t0", updatedAt: "t0" },
        lastSeq: stored.length,
      };
    }
    if (tool === "events") {
      const after = Number(args.afterSeq ?? 0);
      const through = Number(args.throughSeq ?? stored.length);
      const limit = Number(args.limit ?? 1000);
      const events = stored
        .map((event, i) => ({ seq: i + 1, event }))
        .filter((row) => row.seq > after && row.seq <= through)
        .slice(0, limit);
      const answer = { events, lastSeq: stored.length };
      if (late && --late.afterReads === 0) {
        if (stored.length === late.expectedSeq) stored.push(...late.events);
        late = null;
      }
      return answer;
    }
    if (tool === "append_events") {
      const fault = faults.shift();
      if (fault === "lost-before") throw new Error("the connection closed");
      if (fault === "late-1" || fault === "late-2") {
        late = {
          events: args.events as unknown[],
          expectedSeq: Number(args.expectedSeq),
          afterReads: fault === "late-1" ? 1 : 2,
        };
        throw new Error("the request timed out");
      }
      if (fault === "title-first") stored.push({ ts: "t", type: "metadata.title", title: "x" });
      if (args.expectedSeq !== undefined && args.expectedSeq !== stored.length) {
        throw contractError("seq_conflict");
      }
      // Keys reordered, as the contract allows a server to.
      const events = (args.events as Array<Record<string, unknown>>).map((e) =>
        Object.fromEntries(Object.entries(e).reverse()),
      );
      stored.push(...events);
      if (fault === "lost-after") throw new Error("the request timed out");
      return { lastSeq: stored.length };
    }
    throw new Error(`unexpected ${tool}`);
  };
  const store = createContractConversations(call, { assertWorkspace: () => {} }).forScope(SCOPE);
  const appends = () => sent.filter((c) => c.tool === "append_events").map((c) => c.args);
  const texts = () =>
    stored
      .filter((e) => (e as { type: string }).type === "user.message")
      .map((e) => (e as { content: Array<{ text: string }> }).content[0]?.text);
  return { stored, sent, faults, store, appends, texts };
}

describe("an append names its expectedSeq and lands once", () => {
  test("create writes the model binding as the conversation's first event, in the one call", async () => {
    const server = memoryServer();
    const created = await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    expect(created.model).toBe("m");
    expect(server.sent.map((c) => c.tool)).toEqual(["create"]);
    expect(server.stored).toEqual([
      expect.objectContaining({ type: "ai.nimblebrain.model.bound", model: "m" }),
    ]);
  });

  test("every append names the last seq create or the append before answered", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    await server.store.append(CONV, userMessage("one"));
    await server.store.append(CONV, userMessage("two"));
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 2]);
    expect(server.sent.filter((c) => c.tool === "events")).toEqual([]);
  });

  test("with no last seq held, the first append reads it", async () => {
    const server = memoryServer();
    server.stored.push({ ts: "t", type: "user.message", content: [{ text: "earlier" }] });
    await server.store.append(CONV, userMessage("one"));
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1]);
  });

  test("an answer lost after the batch landed is not sent again", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("lost-after");
    await server.store.append(CONV, userMessage("one"));
    await server.store.append(CONV, userMessage("two"));
    expect(server.texts()).toEqual(["one", "two"]);
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 2]);
  });

  test("an answer lost before the batch landed sends it again on the same expectedSeq", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("lost-before");
    await server.store.append(CONV, userMessage("one"));
    expect(server.texts()).toEqual(["one"]);
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 1]);
  });

  test("a send that commits late, between the recovery's two reads, is stored once", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("late-1");
    await server.store.append(CONV, userMessage("one"));
    await server.store.append(CONV, userMessage("two"));
    expect(server.texts()).toEqual(["one", "two"]);
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 2]);
  });

  test("a send that commits late, after the recovery's reads, makes the re-send conflict, and is stored once", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("late-2");
    await server.store.append(CONV, userMessage("one"));
    await server.store.append(CONV, userMessage("two"));
    expect(server.texts()).toEqual(["one", "two"]);
    // The re-send names the seq read before the batch was looked for, so it conflicts.
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 1, 2]);
  });

  test("a seq_conflict from another write sends the batch again on the new last seq", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("title-first");
    await server.store.append(CONV, userMessage("one"));
    expect(server.stored.map((e) => (e as { type: string }).type)).toEqual([
      "ai.nimblebrain.model.bound",
      "metadata.title",
      "user.message",
    ]);
    expect(server.appends().map((a) => a.expectedSeq)).toEqual([1, 2]);
  });

  test("a batch that never lands fails after the last attempt, writing nothing", async () => {
    const server = memoryServer();
    await server.store.create({ model: "m", ownerId: SCOPE.ownerId });
    server.faults.push("lost-before", "lost-before", "lost-before");
    await expect(server.store.append(CONV, userMessage("one"))).rejects.toThrow(
      "the connection closed",
    );
    expect(server.appends()).toHaveLength(APPEND_ATTEMPTS);
    expect(server.texts()).toEqual([]);
  });
});

describe("a chat turn's signal", () => {
  /**
   * A contract whose reads, when given a signal, answer only when it aborts (rejecting), as
   * a hung server's call ends at its caller's cancel; every call's signal is recorded.
   */
  function hungReads() {
    const signals: Array<{ tool: string; signal?: AbortSignal }> = [];
    const call: ContractCall = async (tool, _args, _scope, opts) => {
      signals.push({ tool, ...(opts?.signal ? { signal: opts.signal } : {}) });
      const signal = opts?.signal;
      if (signal) {
        await new Promise((_, reject) => {
          if (signal.aborted) reject(new Error("cancelled"));
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      }
      if (tool === "append_events") return { lastSeq: 1 };
      if (tool === "events") return { events: [], lastSeq: 0 };
      throw new Error(`unexpected ${tool}`);
    };
    return { call, signals };
  }

  test("cancels the turn's reads of its conversation in flight", async () => {
    const { call, signals } = hungReads();
    const turn = new AbortController();
    const store = createContractConversations(call, { assertWorkspace: () => {} }).forScope(
      SCOPE,
      undefined,
      turn.signal,
    );
    const reading = store.readEvents(CONV.id);
    while (!signals.some((s) => s.tool === "events")) await Promise.resolve();
    turn.abort();
    await expect(reading).rejects.toThrow("cancelled");
    expect(signals.find((s) => s.tool === "events")?.signal).toBe(turn.signal);
  });

  test("never cancels its writes: they record the turn, its cancel included", async () => {
    const { call, signals } = hungReads();
    const turn = new AbortController();
    turn.abort();
    const store = createContractConversations(call, { assertWorkspace: () => {} }).forScope(
      SCOPE,
      undefined,
      turn.signal,
    );
    await store.append(CONV, userMessage("after the cancel"));
    const writes = signals.filter((s) => s.tool === "append_events");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.signal).toBeUndefined();
  });
});
