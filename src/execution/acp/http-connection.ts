/**
 * An ACP agent served as a worker on the network, dialed over ACP's Streamable
 * HTTP transport (ADR-0057). The runtime never starts it, and the connection is
 * the same whichever agent the worker serves: what differs per agent is its
 * driver (`./driver.ts`).
 *
 * - Every request carries the runtime's connection credential, which the
 *   worker verifies against the runtime's published key set.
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
 *   tries again with backoff for up to `AGENT_BUSY_BUDGET_MS`, each try a new
 *   connection that may reach another worker, then marks itself busy
 *   (`busy()`), which ends the run as `AgentRuntimeError` `agent_busy`.
 *   Nothing ran on the worker, so this is the run's own first attempt, not a
 *   retry of a refused run.
 */

import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import type { AcpConnection } from "./driver.ts";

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
}

/** How a run's new connection waits out workers at their session cap. */
export interface BusyBackoff {
  /** The longest a run keeps trying, from its first refusal. */
  budgetMs: number;
  /** The first wait, doubled per try up to `maxDelayMs`. */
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

/** The header the transport names an established connection by, on every request after `initialize`. */
const CONNECTION_ID_HEADER = "acp-connection-id";

/** The statuses a worker answers for a connection it does not hold. */
const UNKNOWN_CONNECTION = new Set([404, 410]);

export function createHttpConnection(opts: HttpConnectionOptions): AcpConnection {
  return {
    async open(run) {
      const headers: Record<string, string> = opts.credential
        ? { authorization: `Bearer ${opts.credential()}` }
        : {};
      // A probe asks once: it is bounded to well under the budget, and a busy
      // worker still says nothing about the agent.
      const backoff = run ? { ...AGENT_BUSY_BACKOFF, ...opts.busyBackoff } : undefined;
      const admitted = waitForRoom(opts.fetch ?? fetch, backoff);
      const watched = watchForLoss(admitted.fetch);
      // The worker keeps nothing on disk for a session, so its cwd names nothing.
      return {
        target: createHttpStream(opts.url, { headers, fetch: watched.fetch }),
        cwd: "/",
        lost: watched.lost,
        busy: admitted.busy,
        close: async () => {},
      };
    },
  };
}

/**
 * A fetch for one connection that waits out a worker at its session cap: a new
 * connection's first request (it names no connection yet) refused 503
 * `at capacity` is sent again, after a jittered exponential wait that is never
 * shorter than the worker's `Retry-After`, until the budget runs out. Each try
 * is a new request for a new connection; the worker closes the refused
 * socket, so a Service may route the next to another worker. Once the budget
 * is spent (or with no backoff, at once) the refusal reaches the transport as
 * it came, and `busy()` says why. The request's own signal ends a wait at once:
 * the transport aborts it when the run closes the connection. Any other answer
 * passes through untouched, so a draining or older worker's 503 fails as it did.
 */
function waitForRoom(
  base: typeof fetch,
  backoff: BusyBackoff | undefined,
): { fetch: typeof fetch; busy: () => boolean } {
  let busy = false;
  const waiting = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (new Headers(init?.headers).has(CONNECTION_ID_HEADER)) return base(input, init);
    const signal = init?.signal ?? undefined;
    let started: number | undefined;
    for (let attempt = 0; ; attempt++) {
      const response = await base(input, init);
      if (!(await atCapacity(response))) return response;
      busy = true;
      if (!backoff) return response;
      started ??= backoff.now();
      const delay = busyDelay(backoff, attempt, retryAfterMs(response));
      if (backoff.now() - started + delay > backoff.budgetMs) return response;
      await response.body?.cancel().catch(() => {});
      await backoff.sleep(delay, signal);
      busy = false;
    }
  };
  return { fetch: waiting as typeof fetch, busy: () => busy };
}

/** Whether `response` is a worker's refusal at its session cap. Reads a clone, so the body stays. */
async function atCapacity(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  return text.trim() === AT_CAPACITY_BODY;
}

/** The worker's `Retry-After`, in ms: seconds only (a date names a clock the worker keeps). */
function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/**
 * The wait before try `attempt + 1`: exponential from `baseDelayMs`, capped at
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
