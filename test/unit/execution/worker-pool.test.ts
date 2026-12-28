import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import type { AcpConnectionTarget } from "../../../src/execution/acp/driver.ts";
import { createNimbleBrainAgentDriver } from "../../../src/execution/acp/drivers/nimblebrain-agent.ts";
import {
  type BusyBackoff,
  createHttpConnection,
} from "../../../src/execution/acp/http-connection.ts";
import {
  createWorkerPool,
  type ResolveHost,
  type WorkerPool,
} from "../../../src/execution/acp/worker-pool.ts";
import { AgentRuntimeError } from "../../../src/execution/agent-runtime-error.ts";
import type { ResolvedRun } from "../../../src/execution/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";

// The runtime chooses the worker for each ACP connection (ADR-0082). A scripted
// fetch plays a pool of workers, one per address, so where each request went,
// and what each worker answered, is exact.

const URL_ = "http://agents.pool.test:8080/acp";
const HOST = "agents.pool.test:8080";
const RUN: ResolvedRun = {
  runId: "run_pool",
  conversationId: null,
  system: "",
  messages: [],
  tools: [],
  config: { model: "test:echo", maxIterations: 1, maxInputTokens: 1000, maxOutputTokens: 100 },
};

/** How a worker answers a new connection's first request. */
type FirstAnswer = "accept" | "at capacity" | "draining" | "unreachable";

interface Sent {
  address: string;
  host: string | null;
  method: string;
  connectionId: string | null;
}

interface Pool {
  fetch: typeof fetch;
  sent: Sent[];
  /** The addresses a new connection's first request reached, in order. */
  firsts(): string[];
  answer(address: string, how: FirstAnswer): void;
}

/** Workers at `addresses`, each accepting until told otherwise. */
function workers(addresses: string[]): Pool {
  const answers = new Map<string, FirstAnswer>(addresses.map((a) => [a, "accept"]));
  const sent: Sent[] = [];
  let connections = 0;
  const handler = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const address = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const connectionId = headers.get("acp-connection-id");
    sent.push({ address, host: headers.get("host"), method, connectionId });
    if (!connectionId) {
      const how = answers.get(address) ?? "unreachable";
      if (how === "unreachable") throw new TypeError("connect ECONNREFUSED");
      if (how !== "accept") {
        return new Response(how, { status: 503, headers: { "retry-after": "1" } });
      }
      const request = JSON.parse(String(init?.body)) as { id: number };
      return Response.json(
        { jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } },
        { headers: { "acp-connection-id": `${address}#${connections++}` } },
      );
    }
    // Only the worker that accepted a connection knows it.
    if (!connectionId.startsWith(`${address}#`)) return new Response("unknown", { status: 404 });
    if (method === "GET") {
      return new Response(new ReadableStream({ start() {} }), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(null, { status: 202 });
  };
  return {
    fetch: handler as typeof fetch,
    sent,
    firsts: () => sent.filter((s) => !s.connectionId).map((s) => s.address),
    answer: (address, how) => answers.set(address, how),
  };
}

const resolving =
  (addresses: string[], family = 4): ResolveHost =>
  async () =>
    addresses.map((address) => ({ address, family }));

/** A clock that moves only when the backoff sleeps, recording each wait. */
function fakeClock(): Pick<BusyBackoff, "sleep" | "now"> & { waits: number[] } {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  };
}

function connection(
  pool: WorkerPool,
  served: Pool,
  busyBackoff: Partial<BusyBackoff> = fakeClock(),
  url = URL_,
) {
  return createHttpConnection({
    url,
    credential: () => "connection-jwt",
    fetch: served.fetch,
    pool,
    busyBackoff,
  });
}

/** Send `initialize` on a fresh connection and read what came back. */
async function initialize(target: AcpConnectionTarget): Promise<"ok" | "failed"> {
  const stream = target.target as acp.Stream;
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const wrote = await writer
    .write({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} })
    .then(
      () => true,
      () => false,
    );
  const outcome = !wrote
    ? ("failed" as const)
    : await reader.read().then(
        () => "ok" as const,
        () => "failed" as const,
      );
  reader.releaseLock();
  writer.releaseLock();
  return outcome;
}

async function send(target: AcpConnectionTarget, id: number): Promise<void> {
  const writer = (target.target as acp.Stream).writable.getWriter();
  await writer.write({
    jsonrpc: "2.0",
    id,
    method: "session/new",
    params: { cwd: "/", mcpServers: [] },
  });
  writer.releaseLock();
}

const counts = (pool: WorkerPool) => Object.fromEntries(pool.openConnections());

describe("the worker pool", () => {
  test("spreads connections over the workers by the fewest open", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2", "10.0.0.3"];
    const served = workers(addresses);
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const conn = connection(pool, served);

    const targets = await Promise.all(Array.from({ length: 6 }, () => conn.open(RUN)));
    for (const target of targets) expect(await initialize(target)).toBe("ok");

    expect(counts(pool)).toEqual({ "10.0.0.1": 2, "10.0.0.2": 2, "10.0.0.3": 2 });
    // Closing one frees its worker, which the next connection takes.
    await targets[0]?.close();
    const freed = served.firsts()[0];
    const next = await conn.open(RUN);
    expect(await initialize(next)).toBe("ok");
    expect(served.firsts().at(-1)).toBe(freed);

    for (const target of [...targets, next]) await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("sends every request of a connection to its worker, with the configured Host", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const target = await connection(pool, served).open(RUN);

    expect(await initialize(target)).toBe("ok");
    await send(target, 1);
    await send(target, 2);
    await Bun.sleep(5);
    await (target.target as acp.Stream).writable.close().catch(() => {});
    await target.close();

    const [first] = served.firsts();
    expect(served.sent.some((s) => s.connectionId && s.method === "POST")).toBe(true);
    expect(served.sent.some((s) => s.method === "DELETE")).toBe(true);
    for (const request of served.sent) {
      expect(request.address).toBe(first as string);
      expect(request.host).toBe(HOST);
    }
    expect(target.lost?.()).toBe(false);
  });

  test("brackets an IPv6 worker's address", async () => {
    const addresses = ["fd00::1", "fd00::2"];
    const served = workers(addresses);
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses, 6) });
    const target = await connection(pool, served).open(RUN);
    expect(await initialize(target)).toBe("ok");
    expect(addresses).toContain(served.firsts()[0] as string);
    await target.close();
  });

  test("moves a refused connection to the next worker at once, and backs off only when all refused", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2", "10.0.0.3"];
    const served = workers(addresses);
    served.answer("10.0.0.1", "at capacity");
    served.answer("10.0.0.2", "at capacity");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const target = await connection(pool, served, clock).open(RUN);

    expect(await initialize(target)).toBe("ok");
    expect(clock.waits).toEqual([]);
    // Each refusing worker at most once, ending on the one with room.
    expect(new Set(served.firsts()).size).toBe(served.firsts().length);
    expect(served.firsts().at(-1)).toBe("10.0.0.3");
    expect(counts(pool)).toEqual({ "10.0.0.3": 1 });
    await target.close();
    expect(counts(pool)).toEqual({});

    // Every worker at its cap: one wait per round, each round every worker once.
    for (const a of addresses) served.answer(a, "at capacity");
    served.sent.length = 0;
    let round = 0;
    const busyClock = fakeClock();
    const sleep = busyClock.sleep;
    busyClock.sleep = async (ms, signal) => {
      if (++round === 2) served.answer("10.0.0.2", "accept");
      return sleep(ms, signal);
    };
    const waited = await connection(pool, served, busyClock).open(RUN);
    expect(await initialize(waited)).toBe("ok");
    expect(busyClock.waits).toHaveLength(2);
    // Two full rounds of refusals, then the third reaches the worker with room.
    expect(new Set(served.firsts().slice(0, 3))).toEqual(new Set(addresses));
    expect(new Set(served.firsts().slice(3, 6))).toEqual(new Set(addresses));
    expect(served.firsts().length).toBeLessThanOrEqual(9);
    expect(served.firsts().at(-1)).toBe("10.0.0.2");
    await waited.close();
    expect(counts(pool)).toEqual({});
  });

  test("fails busy once the budget is spent, with nothing counted", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    for (const a of addresses) served.answer(a, "at capacity");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const target = await connection(pool, served).open(RUN);

    expect(await initialize(target)).toBe("failed");
    expect(target.busy?.()).toBe(true);
    expect(counts(pool)).toEqual({});
    await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("moves past a stale address before the session exists", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    served.answer("10.0.0.1", "unreachable");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const targets = await Promise.all([1, 2].map(() => connection(pool, served, clock).open(RUN)));
    for (const target of targets) expect(await initialize(target)).toBe("ok");

    expect(clock.waits).toEqual([]);
    expect(counts(pool)).toEqual({ "10.0.0.2": 2 });
    for (const target of targets) await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("fails to connect, as before, when no worker answers", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers([]);
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const target = await connection(pool, served, clock).open(RUN);

    expect(await initialize(target)).toBe("failed");
    expect(served.firsts().sort()).toEqual(addresses);
    expect(clock.waits).toEqual([]);
    expect(target.busy?.()).toBe(false);
    expect(counts(pool)).toEqual({});
  });

  test("moves past a draining worker before the session exists, with no wait", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    served.answer("10.0.0.1", "draining");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const targets = await Promise.all([1, 2].map(() => connection(pool, served, clock).open(RUN)));
    for (const target of targets) expect(await initialize(target)).toBe("ok");

    expect(clock.waits).toEqual([]);
    expect(counts(pool)).toEqual({ "10.0.0.2": 2 });
    for (const target of targets) await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("fails a run unreachable, with no wait, when every worker is draining", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    for (const a of addresses) served.answer(a, "draining");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const runtime = createAcpRuntime(
      "pool",
      createNimbleBrainAgentDriver(),
      connection(pool, served, clock),
    );

    const err = await rejectionOf(
      runtime.execute(RUN, {
        tools: new StaticToolRouter([], async () => ({ content: [], isError: false })),
        events: { emit: () => {} },
        billSummary: () => {},
      }),
    );

    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_unreachable");
    expect(served.firsts().sort()).toEqual(addresses);
    expect(clock.waits).toEqual([]);
    expect(counts(pool)).toEqual({});
  });

  test("backs off when the round mixes draining and capacity refusals", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    served.answer("10.0.0.1", "draining");
    served.answer("10.0.0.2", "at capacity");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const clock = fakeClock();
    const sleep = clock.sleep;
    clock.sleep = async (ms, signal) => {
      served.answer("10.0.0.2", "accept");
      return sleep(ms, signal);
    };
    const target = await connection(pool, served, clock).open(RUN);

    expect(await initialize(target)).toBe("ok");
    expect(clock.waits).toHaveLength(1);
    expect(counts(pool)).toEqual({ "10.0.0.2": 1 });
    await target.close();
    await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("releases a lost connection's worker when it closes", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    // The worker goes away after `initialize`: a request on the connection is reset.
    const resetting = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new Headers(init?.headers).has("acp-connection-id") && init?.method === "POST") {
        throw new TypeError("socket closed");
      }
      return served.fetch(input, init);
    }) as typeof fetch;
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const target = await connection(pool, { ...served, fetch: resetting }).open(RUN);
    expect(await initialize(target)).toBe("ok");
    expect(counts(pool)).toEqual({ [served.firsts()[0] as string]: 1 });
    await send(target, 1);
    await (target.target as acp.Stream).readable
      .getReader()
      .read()
      .catch(() => {});
    expect(target.lost?.()).toBe(true);
    await target.close();
    expect(counts(pool)).toEqual({});
  });

  test("pins a connection to the one worker resolved, when the pool grows after", async () => {
    let addresses = ["10.0.0.1"];
    let now = 0;
    const served = workers(["10.0.0.1", "10.0.0.2"]);
    const pool = createWorkerPool(URL_, {
      resolve: async () => addresses.map((address) => ({ address, family: 4 })),
      ttlMs: 1_000,
      now: () => now,
    });
    const target = await connection(pool, served).open(RUN);
    expect(await initialize(target)).toBe("ok");
    expect(counts(pool)).toEqual({ "10.0.0.1": 1 });

    // A second worker joins; the open connection stays on the first.
    addresses = ["10.0.0.1", "10.0.0.2"];
    now = 1_000;
    const next = await connection(pool, served).open(RUN);
    expect(await initialize(next)).toBe("ok");
    await send(target, 1);
    await Bun.sleep(5);

    expect(served.firsts()).toEqual(["10.0.0.1", "10.0.0.2"]);
    const later = served.sent.filter((s) => s.connectionId?.startsWith("10.0.0.1#"));
    expect(later.length).toBeGreaterThan(0);
    for (const request of later) {
      expect(request.address).toBe("10.0.0.1");
      expect(request.host).toBe(HOST);
    }
    expect(target.lost?.()).toBe(false);
    await target.close();
    await next.close();
    expect(counts(pool)).toEqual({});
  });

  test("uses the URL as given for one address per family, an IP literal, https, or a failed lookup", async () => {
    const cases: { url: string; resolve: ResolveHost; host: string }[] = [
      {
        url: URL_,
        resolve: async () => [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
        host: "agents.pool.test",
      },
      {
        url: URL_,
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
        host: "agents.pool.test",
      },
      {
        url: "http://127.0.0.1:9/acp",
        resolve: resolving(["10.0.0.1", "10.0.0.2"]),
        host: "127.0.0.1",
      },
      {
        url: "https://agents.pool.test/acp",
        resolve: resolving(["10.0.0.1", "10.0.0.2"]),
        host: "agents.pool.test",
      },
    ];
    for (const c of cases) {
      const served = workers([c.host]);
      const pool = createWorkerPool(c.url, { resolve: c.resolve });
      const target = await connection(pool, served, fakeClock(), c.url).open(RUN);
      expect(await initialize(target)).toBe("ok");
      expect(served.sent[0]?.address).toBe(c.host);
      expect(served.sent[0]?.host).toBeNull();
      await target.close();
      expect(counts(pool)).toEqual({});
    }
  });

  test("caches the answer briefly, and resolves again after", async () => {
    let lookups = 0;
    let now = 0;
    const pool = createWorkerPool(URL_, {
      resolve: async () => {
        lookups++;
        return [
          { address: "10.0.0.1", family: 4 },
          { address: "10.0.0.2", family: 4 },
        ];
      },
      ttlMs: 1_000,
      now: () => now,
    });
    (await pool.choose(new Set()))?.release();
    (await pool.choose(new Set()))?.release();
    expect(lookups).toBe(1);
    now = 1_000;
    (await pool.choose(new Set()))?.release();
    expect(lookups).toBe(2);
    (await pool.choose(new Set(), true))?.release();
    expect(lookups).toBe(3);
  });
});

describe("the probe over a pool", () => {
  const runtime = (pool: WorkerPool, served: Pool) =>
    createAcpRuntime("pool", createNimbleBrainAgentDriver(), connection(pool, served));

  test("asks one worker once, and releases it", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    await runtime(pool, served).probe?.();
    expect(served.firsts()).toHaveLength(1);
    expect(counts(pool)).toEqual({});
  });

  test("does not move on from a draining worker", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    for (const a of addresses) served.answer(a, "draining");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const err = await rejectionOf(runtime(pool, served).probe?.() ?? Promise.resolve());
    expect((err as AgentRuntimeError).code).toBe("agent_unreachable");
    expect(served.firsts()).toHaveLength(1);
    expect(counts(pool)).toEqual({});
  });

  test("does not move on from a worker at its cap", async () => {
    const addresses = ["10.0.0.1", "10.0.0.2"];
    const served = workers(addresses);
    served.answer("10.0.0.1", "at capacity");
    served.answer("10.0.0.2", "at capacity");
    const pool = createWorkerPool(URL_, { resolve: resolving(addresses) });
    const err = await rejectionOf(runtime(pool, served).probe?.() ?? Promise.resolve());
    expect(err).toBeInstanceOf(AgentRuntimeError);
    expect((err as AgentRuntimeError).code).toBe("agent_busy");
    expect(served.firsts()).toHaveLength(1);
    expect(counts(pool)).toEqual({});
  });
});
