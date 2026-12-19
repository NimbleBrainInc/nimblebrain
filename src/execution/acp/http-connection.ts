/**
 * An ACP agent served as a worker on the network, dialed over ACP's Streamable
 * HTTP transport (ADR-0057). The runtime never starts it, and the connection is
 * the same whichever agent the worker serves: what differs per agent is its
 * driver (`./driver.ts`).
 *
 * - Every request carries the runtime's connection credential, which the
 *   worker verifies against the runtime's published key set.
 * - The runtime chooses the worker (ADR-0082): the URL names a pool
 *   (`./worker-pool.ts`), a new connection goes to the worker the runtime
 *   holds the fewest connections to, and every request of the connection goes
 *   to that worker's address, with the configured `Host`, for the
 *   connection's whole life. The connection is counted against the worker
 *   until `close`.
 * - The transport lives as long as the connection, not the run: the runtime
 *   ends a run by `session/cancel` or by closing the connection
 *   (`./acp-runtime.ts`), and both must still reach the worker after the run's
 *   signal has fired.
 * - A worker holds its connections in memory, so one that goes away mid-run
 *   (a rollout drains it, it restarts) takes the connection with it. The
 *   connection's fetch watches for that and marks the connection lost
 *   (`lost()`), which ends the run as `AgentConnectionLostError`
 *   (`./connection-lost.ts`).
 * - A worker at its session cap refuses a new connection before anything
 *   starts (503, body `at capacity`, `Retry-After`). For a run, the connection
 *   moves to the next worker at once (as it does past a draining or
 *   unreachable one), and only when every worker has refused
 *   waits with backoff and tries the pool again, for up to
 *   `AGENT_BUSY_BUDGET_MS`, then marks itself busy (`busy()`), which ends the
 *   run as `AgentRuntimeError` `agent_busy`. Nothing ran on the worker, so this
 *   is the run's own first attempt, not a retry of a refused run. An internal
 *   run (`ResolvedRun.internal`) tries the pool once and does not wait.
 */

import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import type { AcpConnection } from "./driver.ts";
import { type ChosenWorker, createWorkerPool, type WorkerPool } from "./worker-pool.ts";

export interface HttpConnectionOptions {
  /** The worker's ACP endpoint. */
  url: string;
  /**
   * Mints the connection credential presented on every request, or null where
   * the installation has no run key (dev only: the worker then runs on
   * loopback with no connection check).
   */
  credential: (() => string) | null;
  /** The fetch the transport uses. Default: the global one. */
  fetch?: typeof fetch;
  /** How a run waits for a worker at its cap. Default: `AGENT_BUSY_BACKOFF`. */
  busyBackoff?: Partial<BusyBackoff>;
  /** The workers behind `url`. Default: `createWorkerPool(url)`. */
  pool?: WorkerPool;
}

/** How a run's new connection waits once every worker refused it at its session cap. */
export interface BusyBackoff {
  /** The longest a run keeps trying, from its first refusal. */
  budgetMs: number;
  /** The first wait, doubled per round of the pool up to `maxDelayMs`. */
  baseDelayMs: number;
  maxDelayMs: number;
  /** Waits `ms`, rejecting with the signal's reason when it aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
  /** In [0, 1): the jitter. */
  random(): number;
}

/** The total a run waits for a worker with room before it fails as `agent_busy`. */
export const AGENT_BUSY_BUDGET_MS = 15_000;

export const AGENT_BUSY_BACKOFF: BusyBackoff = {
  budgetMs: AGENT_BUSY_BUDGET_MS,
  baseDelayMs: 250,
  maxDelayMs: 4_000,
  sleep: abortableSleep,
  now: () => performance.now(),
  random: Math.random,
};

/** The body a worker at its session cap refuses a new connection with. */
const AT_CAPACITY_BODY = "at capacity";

/** The body a draining worker refuses a new connection with. */
const DRAINING_BODY = "draining";

/** The header the transport names an established connection by, on every request after `initialize`. */
const CONNECTION_ID_HEADER = "acp-connection-id";

/** The statuses a worker answers for a connection it does not hold. */
const UNKNOWN_CONNECTION = new Set([404, 410]);

export function createHttpConnection(opts: HttpConnectionOptions): AcpConnection {
  const pool = opts.pool ?? createWorkerPool(opts.url);
  return {
    async open(run) {
      const headers: Record<string, string> = opts.credential
        ? { authorization: `Bearer ${opts.credential()}` }
        : {};
      // A probe asks one worker once: it is bounded to well under the budget,
      // and a busy worker still says nothing about the agent. An internal run
      // (the door's own model work) tries each worker once and never waits:
      // its caller falls back, and a turn is never delayed for it.
      const backoff = run
        ? {
            ...AGENT_BUSY_BACKOFF,
            ...opts.busyBackoff,
            ...(run.internal ? { budgetMs: 0 } : {}),
          }
        : undefined;
      const admitted = routeToWorker(opts.fetch ?? fetch, pool, backoff);
      const watched = watchForLoss(admitted.fetch);
      // The worker keeps nothing on disk for a session, so its cwd names nothing.
      return {
        target: createHttpStream(opts.url, { headers, fetch: watched.fetch }),
        cwd: "/",
        lost: watched.lost,
        busy: admitted.busy,
        close: async () => admitted.release(),
      };
    },
  };
}

/**
 * A fetch for one connection that chooses its worker and keeps it. The
 * connection's first request (it names no connection yet) goes to the worker
 * the pool chooses; every later request goes to that same worker.
 *
 * For a run, a worker that refuses the first request at its session cap (503
 * `at capacity`) or because it drains (503 `draining`), or that cannot be
 * reached (a stale address: refused, reset), is released and the next is
 * tried at once, fewest connections first, never one this round already
 * tried. Only when every worker of the round has refused or failed, and at
 * least one refused for capacity, does the connection wait (a jittered
 * exponential wait never shorter than the last `Retry-After`) and start a
 * fresh round on a fresh resolution, until the budget runs out. Then (or for
 * a probe, which asks the one worker it chose once) the refusal reaches the
 * transport as it came, and `busy()` says why. A round with no capacity
 * refusal ends as its last worker answered: a draining refusal passes
 * through, a failure is thrown, both an unreachable worker. The request's own
 * signal ends a try or a wait at once: the transport aborts it when the run
 * closes the connection. Any other answer passes through untouched and keeps
 * its worker.
 */
function routeToWorker(
  base: typeof fetch,
  pool: WorkerPool,
  backoff: BusyBackoff | undefined,
): { fetch: typeof fetch; busy: () => boolean; release: () => void } {
  let busy = false;
  let worker: ChosenWorker | undefined;
  const take = async (tried: Set<string | undefined>, refresh: boolean) => {
    worker?.release();
    worker = await pool.choose(tried, refresh);
    if (worker) tried.add(worker.address);
    return worker;
  };
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    base(...pool.route(worker, input, init));

  /**
   * One round: each worker once, until one takes the request. Resolves with
   * its answer (`final`), or, when none took it, with the last capacity
   * refusal to wait out (`final` false). With no capacity refusal (every
   * worker draining or unreachable) the round ends as the last worker
   * answered: its draining refusal passes through, or its failure is thrown.
   */
  const round = async (
    input: Parameters<typeof fetch>[0],
    init: RequestInit | undefined,
    refresh: boolean,
  ): Promise<{ response: Response; final: boolean }> => {
    const tried = new Set<string | undefined>();
    const refusals = roundRefusals();
    while (await take(tried, refresh && tried.size === 0)) {
      let response: Response;
      try {
        response = await send(input, init);
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        await refusals.failed(err);
        continue;
      }
      const refusal = await refusalOf(response);
      if (!refusal) return { response, final: true };
      await refusals.refused(response, refusal);
    }
    return refusals.end();
  };

  const routed = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (new Headers(init?.headers).has(CONNECTION_ID_HEADER)) return send(input, init);
    if (!backoff) {
      await take(new Set(), false);
      const response = await send(input, init);
      busy = await atCapacity(response);
      return response;
    }
    let started: number | undefined;
    for (let attempt = 0; ; attempt++) {
      const { response, final } = await round(input, init, attempt > 0);
      if (final) return response;
      busy = true;
      started ??= backoff.now();
      const delay = busyDelay(backoff, attempt, retryAfterMs(response));
      if (backoff.now() - started + delay > backoff.budgetMs) return response;
      await response.body?.cancel().catch(() => {});
      await backoff.sleep(delay, init?.signal ?? undefined);
      busy = false;
    }
  };
  return {
    fetch: routed as typeof fetch,
    busy: () => busy,
    release: () => worker?.release(),
  };
}

/**
 * What a round's refusals and failures come to once every worker was tried:
 * the last capacity refusal, to wait out (`final` false); else the last
 * answer, a draining refusal passed through or a failure thrown. A refusal
 * that is not the answer has its body cancelled, so its socket closes.
 */
function roundRefusals(): {
  refused(response: Response, refusal: string): Promise<void>;
  failed(err: unknown): Promise<void>;
  end(): Promise<{ response: Response; final: boolean }>;
} {
  let capacity: Response | undefined;
  let last: { response: Response } | { error: unknown } | undefined;
  const drop = async (response: Response | undefined) => {
    await response?.body?.cancel().catch(() => {});
  };
  const dropLast = () => drop(last && "response" in last ? last.response : undefined);
  return {
    async refused(response, refusal) {
      await dropLast();
      last = undefined;
      if (refusal === AT_CAPACITY_BODY) {
        await drop(capacity);
        capacity = response;
      } else {
        last = { response };
      }
    },
    async failed(error) {
      await dropLast();
      last = { error };
    },
    async end() {
      if (capacity) {
        await dropLast();
        return { response: capacity, final: false };
      }
      if (last && "response" in last) return { response: last.response, final: true };
      throw last?.error;
    },
  };
}

/** Whether `response` is a worker's refusal at its session cap. Reads a clone, so the body stays. */
async function atCapacity(response: Response): Promise<boolean> {
  return (await refusalOf(response)) === AT_CAPACITY_BODY;
}

/**
 * A worker's refusal of a new connection that another worker may take: at its
 * session cap, or draining. Reads a clone, so the body stays.
 */
async function refusalOf(response: Response): Promise<string | undefined> {
  if (response.status !== 503) return undefined;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  const body = text.trim();
  return body === AT_CAPACITY_BODY || body === DRAINING_BODY ? body : undefined;
}

/** The worker's `Retry-After`, in ms: seconds only (a date names a clock the worker keeps). */
function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/**
 * The wait before round `attempt + 1` of the pool: exponential from `baseDelayMs`, capped at
 * `maxDelayMs`, never under the worker's `Retry-After`, plus up to half again
 * at random, so runs refused together do not all return together.
 */
export function busyDelay(backoff: BusyBackoff, attempt: number, retryAfter: number): number {
  const exponential = Math.min(backoff.maxDelayMs, backoff.baseDelayMs * 2 ** attempt);
  const floor = Math.max(exponential, Math.min(retryAfter, backoff.maxDelayMs));
  return Math.round(floor * (1 + backoff.random() / 2));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A fetch for one connection that marks the connection lost when the worker
 * no longer holds it. It changes nothing the transport sees: every response
 * and failure reaches the transport as it came, which closes as it would
 * anyway. Only requests on an established connection count, which are the ones
 * that name it (the transport sends the connection id only after `initialize`
 * succeeded), so a worker that refuses a new connection (draining, down) is a
 * failure to connect, not a lost connection. A request the transport aborted
 * itself counts for nothing, and neither does the DELETE it sends whenever it
 * closes, whatever closed it. The connection is lost when, on such a request:
 *
 * - the worker answers that it does not know the connection (404, 410), as
 *   another worker does once a request reaches it in the owner's place;
 * - the request fails to connect or is reset;
 * - a server stream (an SSE GET) ends or breaks, as when the worker stops.
 *
 * One run holds one session, so a server stream does not end while its run
 * goes on: a stream that does is the worker going away.
 */
function watchForLoss(base: typeof fetch): { fetch: typeof fetch; lost: () => boolean } {
  let lost = false;
  const watched = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const signal = init?.signal ?? undefined;
    const counts = method !== "DELETE" && new Headers(init?.headers).has(CONNECTION_ID_HEADER);
    if (!counts) return base(input, init);
    const markUnlessAborted = () => {
      if (!signal?.aborted) lost = true;
    };
    let response: Response;
    try {
      response = await base(input, init);
    } catch (err) {
      markUnlessAborted();
      throw err;
    }
    if (UNKNOWN_CONNECTION.has(response.status)) lost = true;
    if (method !== "GET" || !response.ok || !response.body) return response;
    return new Response(watchStream(response.body, markUnlessAborted), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return { fetch: watched as typeof fetch, lost: () => lost };
}

/**
 * `body` passed through, calling `ended` when it ends or breaks. A cancel is
 * the reader's own (it stopped reading), so it is passed on and counts for nothing.
 */
function watchStream(
  body: ReadableStream<Uint8Array>,
  ended: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          ended();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        ended();
        controller.error(err);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
