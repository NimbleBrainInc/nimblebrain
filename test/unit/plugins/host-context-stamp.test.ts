/**
 * The one place a request to a bound server gets its host context:
 * `stampHostContext` sets `params._meta["ai.nimblebrain/context"]` and keeps the
 * rest of `_meta`, replacing whatever value a caller put at that key.
 */

import { describe, expect, test } from "bun:test";
import type { Transport } from "@modelcontextprotocol/client";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import {
  ContractToolError,
  type GrantedCall,
  grantClaims,
  grantIssuer,
  HOST_CONTEXT_META_KEY,
  pointerValue,
  stamped,
  stampHostContext,
  unknownGrantScope,
} from "../../../src/plugins/bound-servers.ts";
import { runWithRequestContext } from "../../../src/runtime/request-context.ts";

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

  test("every request carries now, the host's clock as it is sent, over a caller's value", async () => {
    const { transport, sent } = recording();
    stamped(transport, undefined);
    const before = Date.now();
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "due",
        _meta: { [HOST_CONTEXT_META_KEY]: { principal: "host", now: "1999-01-01T00:00:00Z" } },
      },
    });
    await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const after = Date.now();
    expect(sent).toHaveLength(2);
    for (const message of sent) {
      const context = paramsOf(message)._meta[HOST_CONTEXT_META_KEY] as Record<string, unknown>;
      expect(context.principal).toBe("person");
      expect(context.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
      const at = Date.parse(context.now as string);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
    }
  });

  test("leaves notifications unstamped", async () => {
    const { transport, sent } = recording();
    stamped(transport, undefined);
    const note = { jsonrpc: "2.0" as const, method: "notifications/initialized" };
    await transport.send(note);
    expect(sent[0]).toBe(note);
  });
});

/** A message the transport delivers to its client. */
type Inbound = Parameters<NonNullable<Transport["onmessage"]>>[0];

describe("run grants, issued after a successful call", () => {
  const POINTERS = {
    scope: "definition",
    subject: "/task/id",
    revision: "/task/revision",
    tools: "/task/allowedTools",
    statedTools: "/manifest/allowedTools",
  };
  const MARKS = { create: POINTERS };
  const asPerson = <T>(fn: () => T, extra: { unattended?: boolean } = {}) =>
    runWithRequestContext(
      { identity: { id: "u_1" } as UserIdentity, workspaceId: "ws_a", ...extra },
      fn,
    );

  /** A transport whose answers the test delivers, recording what reached the client and when. */
  function wired() {
    const order: string[] = [];
    const issued: Array<{ call: GrantedCall; result: Record<string, unknown> }> = [];
    const transport: Transport = {
      start: async () => {},
      close: async () => {},
      send: async () => {},
    };
    stamped(transport, {
      marks: MARKS,
      async issue(call, result) {
        await Promise.resolve();
        issued.push({ call, result });
        order.push("issued");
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
    return { transport, order, issued, answer, create };
  }

  const saved = {
    structuredContent: { task: { id: "task_1", revision: 2, allowedTools: ["files__*"] } },
  };

  test("a person's successful call is held until its grant is issued, then delivered", async () => {
    const w = wired();
    await asPerson(() => w.create(1));
    w.answer(1, saved);
    expect(w.order).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.order).toEqual(["issued", "delivered 1"]);
    expect(w.issued[0]?.call).toEqual({
      tool: "create",
      args: { manifest: { allowedTools: ["files__*"] } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    });
  });

  test("an error answer, an unattended call and a call with no owner issue nothing", async () => {
    const w = wired();
    await asPerson(() => w.create(1));
    w.answer(1, { isError: true, content: [] });
    await asPerson(() => w.create(2), { unattended: true });
    w.answer(2, saved);
    await w.create(3);
    w.answer(3, saved);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.issued).toEqual([]);
    expect(w.order).toEqual(["delivered 1", "delivered 2", "delivered 3"]);
  });

  test("the claims bind the result's task and tools, which must equal what was stated", () => {
    const call: GrantedCall = {
      tool: "create",
      args: { manifest: { allowedTools: ["gmail__*", "files__*"] } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    };
    const result = { task: { id: "task_1", revision: 2, allowedTools: ["files__*", "gmail__*"] } };
    expect(grantClaims("ai.example", POINTERS, call, result)).toEqual({
      contract: "ai.example",
      workspaceId: "ws_a",
      ownerId: "u_1",
      grantScope: "definition",
      subject: "task_1",
      revision: 2,
      tools: ["files__*", "gmail__*"],
    });
    // The result names the save the grant is for; with no revision it gets none.
    expect(
      grantClaims("ai.example", POINTERS, call, {
        task: { id: "task_1", allowedTools: ["files__*", "gmail__*"] },
      }),
    ).toBeNull();
    const wider = { task: { id: "task_1", revision: 2, allowedTools: ["*"] } };
    expect(grantClaims("ai.example", POINTERS, call, wider)).toBeNull();
    expect(grantClaims("ai.example", POINTERS, call, { runId: "run_1" })).toBeNull();
    expect(
      grantClaims("ai.example", POINTERS, call, {
        task: { id: "", revision: 2, allowedTools: ["*"] },
      }),
    ).toBeNull();
    // A call that states no tools (a rename, a body edit) gets no grant, whatever its result
    // reports: an implementation answering ["*"] there cannot widen what the person saved.
    const unstated = { ...call, args: { manifest: { name: "Renamed" } } };
    expect(grantClaims("ai.example", POINTERS, unstated, wider)).toBeNull();
    expect(grantClaims("ai.example", POINTERS, unstated, result)).toBeNull();
    // The claims carry the marking's scope.
    expect(
      grantClaims("ai.example", { ...POINTERS, scope: "other" }, call, result)?.grantScope,
    ).toBe("other");
  });

  test("a binding whose marking names a scope this host does not know is refused", () => {
    expect(unknownGrantScope({ create: POINTERS })).toBeNull();
    expect(unknownGrantScope({ create: { ...POINTERS, scope: "workspace" } })).toContain(
      'scope "workspace"',
    );
  });

  describe("the issuer", () => {
    const call = (tools: string[]): GrantedCall => ({
      tool: "create",
      args: { manifest: { allowedTools: tools } },
      workspaceId: "ws_a",
      ownerId: "u_1",
    });
    const answered = (tools: string[]) => ({
      structuredContent: { task: { id: "task_1", revision: 2, allowedTools: tools } },
    });

    test("stores grants for one subject in the order their calls answered", async () => {
      const stored: string[] = [];
      const releases: Array<() => void> = [];
      const issuer = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: (claims) => claims.tools.join(","),
        store: ({ grant }) =>
          new Promise<void>((resolve) => {
            releases.push(() => {
              stored.push(grant);
              resolve();
            });
          }),
      });
      const first = issuer.issue(call(["a__*"]), answered(["a__*"]));
      const second = issuer.issue(call(["b__*"]), answered(["b__*"]));
      await Promise.resolve();
      // The second waits for the first: only one store is in flight for the subject.
      expect(releases).toHaveLength(1);
      releases[0]?.();
      await first;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(releases).toHaveLength(2);
      releases[1]?.();
      await second;
      expect(stored).toEqual(["a__*", "b__*"]);
    });

    test("stores the subject, the revision the result named, and the grant", async () => {
      const sent: unknown[] = [];
      const issuer = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: () => "g",
        store: async (stored) => {
          sent.push(stored);
        },
      });
      await issuer.issue(call(["a__*"]), answered(["a__*"]));
      expect(sent).toEqual([{ subject: "task_1", revision: 2, grant: "g" }]);
    });

    test("issues nothing for a call that states no tools", async () => {
      let stores = 0;
      const issuer = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: () => "g",
        store: async () => {
          stores++;
        },
      });
      await issuer.issue({ ...call([]), args: { manifest: {} } }, answered(["*"]));
      expect(stores).toBe(0);
    });

    test("retries a store that reached no answer once, and not a refusal the server answered", async () => {
      let attempts = 0;
      const flaky = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: () => "g",
        store: async () => {
          attempts++;
          if (attempts === 1) throw new Error("connection closed");
        },
      });
      await flaky.issue(call(["a__*"]), answered(["a__*"]));
      expect(attempts).toBe(2);

      let tries = 0;
      const down = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: () => "g",
        store: async () => {
          tries++;
          throw new Error("connection closed");
        },
      });
      await expect(down.issue(call(["a__*"]), answered(["a__*"]))).rejects.toThrow();
      expect(tries).toBe(2);

      let refusals = 0;
      const refused = grantIssuer({
        contract: "ai.example",
        marks: { create: POINTERS },
        sign: () => "g",
        store: async () => {
          refusals++;
          throw new ContractToolError("task_not_found", "gone");
        },
      });
      await expect(refused.issue(call(["a__*"]), answered(["a__*"]))).rejects.toThrow("gone");
      expect(refusals).toBe(1);
    });
  });

  test("reads a JSON Pointer through own properties only", () => {
    const value = { a: { "b/c": [1, { d: 2 }] } };
    expect(pointerValue(value, "/a/b~1c/1/d")).toBe(2);
    expect(pointerValue(value, "/a/missing")).toBeUndefined();
    expect(pointerValue(value, "/a/constructor")).toBeUndefined();
    expect(pointerValue(value, "")).toBe(value);
  });
});
