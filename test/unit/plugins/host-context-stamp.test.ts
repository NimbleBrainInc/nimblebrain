/**
 * The one place a request to a bound server gets its host context:
 * `stampHostContext` sets `params._meta["ai.nimblebrain/context"]` and keeps the
 * rest of `_meta`, replacing whatever value a caller put at that key.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transport } from "@modelcontextprotocol/client";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { withSpan } from "../../../src/observability/index.ts";
import {
  type ConsentCall,
  consentRecord,
  consentRecorder,
  HOST_CONTEXT_META_KEY,
  pointerValue,
  stamped,
  stampHostContext,
  unknownConsentScope,
} from "../../../src/plugins/bound-servers.ts";
import { createFilesystemRunConsents } from "../../../src/providers/consent/filesystem.ts";
import { runWithRequestContext } from "../../../src/runtime/request-context.ts";
import { createRunConsentLedger, type RunConsentLedger } from "../../../src/runtime/run-consent.ts";
import { spanExporter } from "../../helpers/span-exporter.ts";

/** The params of a stamped request. */
function paramsOf(message: unknown): { name?: string; _meta: Record<string, unknown> } {
  return (message as { params: { name?: string; _meta: Record<string, unknown> } }).params;
}

const person = { principal: "person" as const, workspaceId: "ws_a", ownerId: "u_1" };

describe("stampHostContext", () => {
  test("overwrites a caller's context and keeps every other _meta key", () => {
    const out = paramsOf(
      stampHostContext(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create",
            _meta: { [HOST_CONTEXT_META_KEY]: { principal: "host" }, other: 1 },
          },
        },
        person,
      ),
    );
    expect(out.name).toBe("create");
    expect(out._meta).toEqual({ [HOST_CONTEXT_META_KEY]: person, other: 1 });
  });

  test("adds the context to a request with no params", () => {
    const out = paramsOf(stampHostContext({ jsonrpc: "2.0", id: 2, method: "tools/list" }, person));
    expect(out._meta[HOST_CONTEXT_META_KEY]).toEqual(person);
  });

  test("leaves notifications and responses alone", () => {
    const note = { jsonrpc: "2.0" as const, method: "notifications/initialized" };
    expect(stampHostContext(note, person)).toBe(note);
    const response = { jsonrpc: "2.0" as const, id: 3, result: {} };
    expect(stampHostContext(response, person)).toBe(response);
  });
});

describe("stamped", () => {
  /** A transport that records what it is asked to send. */
  function recording(): { transport: Transport; sent: unknown[] } {
    const sent: unknown[] = [];
    const transport: Transport = {
      start: async () => {},
      close: async () => {},
      send: async (message) => {
        sent.push(message);
      },
    };
    return { transport, sent };
  }

  test("every request carries now, the host's clock as it is sent, and the contract version, over a caller's value", async () => {
    const { transport, sent } = recording();
    stamped(transport, "1.0");
    const before = Date.now();
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "due",
        _meta: {
          [HOST_CONTEXT_META_KEY]: {
            principal: "host",
            now: "1999-01-01T00:00:00Z",
            contractVersion: "9.9",
          },
        },
      },
    });
    await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const after = Date.now();
    expect(sent).toHaveLength(2);
    for (const message of sent) {
      const context = paramsOf(message)._meta[HOST_CONTEXT_META_KEY] as Record<string, unknown>;
      expect(context.principal).toBe("person");
      expect(context.contractVersion).toBe("1.0");
      expect(context.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
      const at = Date.parse(context.now as string);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
    }
  });

  test("a request sent inside a span carries its traceparent beside the context; outside one, none", async () => {
    // The exporter is the whole process's, so it may hold another file's spans.
    spanExporter.reset();
    const { transport, sent } = recording();
    stamped(transport, "1.0");
    let ids = { traceId: "", spanId: "" };
    await withSpan("contract.call", {}, async () => {
      await transport.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "due" },
      });
    });
    const span = spanExporter.getFinishedSpans().find((s) => s.name === "contract.call");
    if (span) ids = span.spanContext();
    await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "due" } });
    const inside = paramsOf(sent[0])._meta;
    expect(inside.traceparent).toBe(`00-${ids.traceId}-${ids.spanId}-01`);
    expect(inside[HOST_CONTEXT_META_KEY]).toBeDefined();
    expect(paramsOf(sent[1])._meta.traceparent).toBeUndefined();
  });

  test("leaves notifications unstamped", async () => {
    const { transport, sent } = recording();
    stamped(transport, "1.0");
    const note = { jsonrpc: "2.0" as const, method: "notifications/initialized" };
    await transport.send(note);
    expect(sent[0]).toBe(note);
  });
});

/** A message the transport delivers to its client. */
type Inbound = Parameters<NonNullable<Transport["onmessage"]>>[0];

describe("run consent, recorded after a successful call", () => {
  const POINTERS = {
    scope: "definition",
    subject: "/task/id",
    statedTools: "/manifest/allowedTools",
  };
  const MARKS = { create: POINTERS };
  const asPerson = <T>(fn: () => T, extra: { unattended?: boolean } = {}) =>
    runWithRequestContext(
      { identity: { id: "u_1" } as UserIdentity, workspaceId: "ws_a", ...extra },
      fn,
    );

  /** A transport whose answers the test delivers, recording what reached the client and when. */
  function wired(record?: () => Promise<void>) {
    const order: string[] = [];
    const recorded: Array<{ call: ConsentCall; result: Record<string, unknown> }> = [];
    let settles = 0;
    const transport: Transport = {
      start: async () => {},
      close: async () => {},
      send: async () => {},
    };
    stamped(transport, "1.0", {
      marks: MARKS,
      saving: () => {
        order.push("saving");
        return () => {
          settles++;
          order.push("settled");
        };
      },
      async record(call, result) {
        await Promise.resolve();
        await record?.();
        recorded.push({ call, result });
        order.push("recorded");
      },
    });
    transport.onmessage = (message) => order.push(`delivered ${(message as { id: number }).id}`);
    const answer = (id: number, result: Record<string, unknown>) =>
      transport.onmessage?.({ jsonrpc: "2.0", id, result } as Inbound);
    const create = (id: number) =>
      transport.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "create", arguments: { manifest: { allowedTools: ["files__*"] } } },
      });
    return { transport, order, recorded, answer, create, settles: () => settles };
  }

  const saved = { structuredContent: { task: { id: "task_1", allowedTools: ["files__*"] } } };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("a person's successful call is in flight from its send, and held until recorded", async () => {
    const w = wired();
    await asPerson(() => w.create(1));
    expect(w.order).toEqual(["saving"]);
    w.answer(1, saved);
    expect(w.order).toEqual(["saving"]);
    await tick();
    expect(w.order).toEqual(["saving", "recorded", "settled", "delivered 1"]);
    expect(w.recorded[0]?.call).toEqual({
      tool: "create",
      args: { manifest: { allowedTools: ["files__*"] } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    });
  });

  test("an error answer settles and delivers at once; an unattended or ownerless call is not a save", async () => {
    const w = wired();
    await asPerson(() => w.create(1));
    w.answer(1, { isError: true, content: [] });
    await asPerson(() => w.create(2), { unattended: true });
    w.answer(2, saved);
    await w.create(3);
    w.answer(3, saved);
    await tick();
    expect(w.recorded).toEqual([]);
    expect(w.order).toEqual(["saving", "settled", "delivered 1", "delivered 2", "delivered 3"]);
  });

  test("a record that fails still settles and delivers the answer", async () => {
    const w = wired(async () => {
      throw new Error("disk full");
    });
    await asPerson(() => w.create(1));
    w.answer(1, saved);
    await tick();
    expect(w.order).toEqual(["saving", "settled", "delivered 1"]);
  });

  test("a connection that closes settles every call in flight on it", async () => {
    const w = wired();
    let closed = 0;
    w.transport.onclose = () => {
      closed++;
    };
    await asPerson(() => w.create(1));
    await asPerson(() => w.create(2));
    w.transport.onclose?.();
    expect(w.settles()).toBe(2);
    expect(closed).toBe(1);
  });

  /** A transport stamped over a real ledger, with a server stub the test answers for. */
  function overLedger() {
    const ledger = createRunConsentLedger(
      createFilesystemRunConsents({ dir: mkdtempSync(join(tmpdir(), "stamp-consent-")) }),
    );
    const transport: Transport = {
      start: async () => {},
      close: async () => {},
      send: async () => {},
    };
    stamped(transport, "1.0", consentRecorder({ contract: "ai.example", marks: MARKS, ledger }));
    const delivered: unknown[] = [];
    transport.onmessage = (message) => delivered.push(message);
    const create = (id: number, options?: { requestSignal: AbortSignal }) =>
      transport.send(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "create", arguments: { manifest: { allowedTools: ["a__*"] } } },
        },
        options,
      );
    const answer = (id: number) => transport.onmessage?.({ jsonrpc: "2.0", id, result: saved });
    const key = { contract: "ai.example", workspaceId: "ws_a", ownerId: "u_1", subject: "task_1" };
    return { ledger, transport, delivered, create, answer, key };
  }

  test("a cancelled or timed-out call settles at once, so a lookup does not wait for it", async () => {
    const { ledger, transport, create, key } = overLedger();
    await asPerson(() => create(1));
    await transport.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "timed out" },
    });
    const aborted = new AbortController();
    await asPerson(() => create(2, { requestSignal: aborted.signal }));
    aborted.abort();
    const started = Date.now();
    expect(await ledger.lookup(key)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a success the server sent before it saw the cancel still records what was stated", async () => {
    const { ledger, transport, delivered, create, answer, key } = overLedger();
    await asPerson(() => create(1));
    await transport.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "timed out" },
    });
    answer(1);
    await tick();
    expect(delivered).toHaveLength(1);
    expect(await ledger.lookup(key)).toEqual({ tools: ["a__*"] });
  });

  test("two owners whose saves name one subject each record their own", async () => {
    const { ledger, create, answer, key } = overLedger();
    const as = (owner: string, fn: () => Promise<void>) =>
      runWithRequestContext({ identity: { id: owner } as UserIdentity, workspaceId: "ws_a" }, fn);
    await as("u_1", () => create(1));
    answer(1);
    await tick();
    await as("u_2", () => create(2));
    answer(2);
    await tick();
    expect(await ledger.lookup(key)).toEqual({ tools: ["a__*"] });
    expect(await ledger.lookup({ ...key, ownerId: "u_2" })).toEqual({ tools: ["a__*"] });
    expect(await ledger.lookup({ ...key, ownerId: "u_3" })).toBeNull();
  });

  test("the record is the result's subject, the call's owner, and the tools the call stated", () => {
    const call: ConsentCall = {
      tool: "create",
      args: { manifest: { allowedTools: ["gmail__*", "files__*"] } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    };
    const result = { task: { id: "task_1", allowedTools: ["*"] } };
    // The result's tools are never read: a server cannot widen what the person stated.
    expect(consentRecord("ai.example", POINTERS, call, result)).toEqual({
      key: { contract: "ai.example", workspaceId: "ws_a", ownerId: "u_1", subject: "task_1" },
      consent: { tools: ["gmail__*", "files__*"] },
    });
    expect(consentRecord("ai.example", POINTERS, call, { runId: "run_1" })).toBeNull();
    expect(consentRecord("ai.example", POINTERS, call, { task: { id: "" } })).toBeNull();
    // A call that states no tools (a rename, a body edit) records nothing, whatever its result.
    for (const manifest of [{ name: "Renamed" }, { allowedTools: [] }, { allowedTools: [""] }]) {
      expect(
        consentRecord("ai.example", POINTERS, { ...call, args: { manifest } }, result),
      ).toBeNull();
    }
  });

  test("the recorder writes through the ledger, and nothing for a call that states no tools", async () => {
    const puts: unknown[] = [];
    const ledger: RunConsentLedger = {
      saving: () => () => {},
      record: async (key, consent) => {
        puts.push({ key, consent });
      },
      lookup: async () => null,
    };
    const recorder = consentRecorder({ contract: "ai.example", marks: MARKS, ledger });
    const call: ConsentCall = {
      tool: "create",
      args: { manifest: { allowedTools: ["a__*"] } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    };
    await recorder.record(call, saved);
    await recorder.record({ ...call, args: { manifest: {} } }, saved);
    expect(puts).toEqual([
      {
        key: { contract: "ai.example", workspaceId: "ws_a", ownerId: "u_1", subject: "task_1" },
        consent: { tools: ["a__*"] },
      },
    ]);
  });

  test("a binding whose marking names a scope this host does not know is refused", () => {
    expect(unknownConsentScope({ create: POINTERS })).toBeNull();
    expect(unknownConsentScope({ create: { ...POINTERS, scope: "workspace" } })).toContain(
      'scope "workspace"',
    );
  });

  test("reads a JSON Pointer through own properties only", () => {
    const value = { a: { "b/c": [1, { d: 2 }] } };
    expect(pointerValue(value, "/a/b~1c/1/d")).toBe(2);
    expect(pointerValue(value, "/a/missing")).toBeUndefined();
    expect(pointerValue(value, "/a/constructor")).toBeUndefined();
    expect(pointerValue(value, "")).toBe(value);
  });
});
