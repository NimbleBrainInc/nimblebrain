/**
 * The workers behind one configured runtime URL, and the choice of one for
 * each new ACP connection (ADR-0082).
 *
 * A worker holds its connections in memory and answers another worker's
 * connection 404, so every request of a connection must reach the worker that
 * accepted it. The runtime chooses that worker itself: the URL's host names a
 * pool (a headless Service resolves to every ready worker), and a new
 * connection goes to the address the runtime holds the fewest open
 * connections to. The count is the runtime's own, not polled from the
 * workers: the runtime is the pool's only client, so its count is exact and
 * costs no request. The worker still decides whether it takes a connection
 * (`./http-connection.ts` moves on when one refuses).
 *
 * The answer is cached for `ttlMs`, short, because a draining worker leaves
 * the answer and a new one joins it. A host that resolves to one worker is
 * still a pool, of one: its connections are pinned to that address, so a
 * worker that joins later never receives a request for a connection it did
 * not accept. A host that is an IP literal, also answers in another family
 * (`localhost`), or does not resolve is used as given, and so is an https URL,
 * whose certificate names the host and not an address.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { log } from "../../observability/log.ts";

/** Every address `host` resolves to. Default: `lookup(host, { all: true })`. */
export type ResolveHost = (host: string) => Promise<{ address: string; family: number }[]>;

export interface WorkerPoolOptions {
  resolve?: ResolveHost;
  /** How long one answer is used. Default: `WORKER_RESOLVE_TTL_MS`. */
  ttlMs?: number;
  now?: () => number;
}

/** How long the pool uses one DNS answer before it asks again. */
export const WORKER_RESOLVE_TTL_MS = 5_000;

/** One worker a connection is counted against, from its choice until `release`. */
export interface ChosenWorker {
  /** The worker's address, or undefined when the URL is used as given. */
  address: string | undefined;
  /** Uncounts the connection. Runs once, whatever calls it again. */
  release(): void;
}

export interface WorkerPool {
  /**
   * Choose a worker for a new connection and count the connection against it:
   * the address with the fewest open connections, ties taken in turn, leaving
   * out `exclude` (the workers this connection already tried). Undefined when
   * every worker is excluded. `refresh` resolves again whatever the cache holds.
   */
  choose(
    exclude: ReadonlySet<string | undefined>,
    refresh?: boolean,
  ): Promise<ChosenWorker | undefined>;
  /** The request `input`/`init` sent to `worker`: its address, the configured `Host`. */
  route(
    worker: ChosenWorker | undefined,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): [Parameters<typeof fetch>[0], RequestInit | undefined];
  /** The open connections counted per address. */
  openConnections(): ReadonlyMap<string, number>;
}

const defaultResolve: ResolveHost = (host) => lookup(host, { all: true });

export function createWorkerPool(url: string, opts: WorkerPoolOptions = {}): WorkerPool {
  const configured = new URL(url);
  const host = configured.hostname.replace(/^\[(.*)\]$/, "$1");
  const routable = configured.protocol === "http:" && isIP(host) === 0;
  const resolve = opts.resolve ?? defaultResolve;
  const ttlMs = opts.ttlMs ?? WORKER_RESOLVE_TTL_MS;
  const now = opts.now ?? (() => performance.now());
  const counts = new Map<string, number>();
  let cached: { at: number; addresses: Promise<string[]> } | undefined;
  let turn = 0;

  const addresses = (refresh: boolean): Promise<string[]> => {
    if (!routable) return Promise.resolve([]);
    if (!refresh && cached && now() - cached.at < ttlMs) return cached.addresses;
    const pending = resolveWorkers(resolve, host);
    cached = { at: now(), addresses: pending };
    return pending;
  };

  const counted = (address: string): ChosenWorker => {
    counts.set(address, (counts.get(address) ?? 0) + 1);
    let released = false;
    return {
      address,
      release() {
        if (released) return;
        released = true;
        const left = (counts.get(address) ?? 1) - 1;
        if (left > 0) counts.set(address, left);
        else counts.delete(address);
      },
    };
  };

  return {
    async choose(exclude, refresh = false) {
      const workers = await addresses(refresh);
      // No pool to choose from: the URL as given is the one worker.
      if (workers.length === 0) {
        return exclude.has(undefined) ? undefined : { address: undefined, release() {} };
      }
      const candidates = workers.filter((a) => !exclude.has(a));
      if (candidates.length === 0) return undefined;
      const fewest = Math.min(...candidates.map((a) => counts.get(a) ?? 0));
      const tied = candidates.filter((a) => (counts.get(a) ?? 0) === fewest);
      const address = tied[turn++ % tied.length] as string;
      log.debug("execution", "[acp] connection routed to a worker", {
        address,
        open: fewest,
        workers: workers.length,
      });
      return counted(address);
    },
    route(worker, input, init) {
      if (!worker?.address) return [input, init];
      const target = new URL(input instanceof Request ? input.url : String(input));
      target.hostname = isIP(worker.address) === 6 ? `[${worker.address}]` : worker.address;
      const headers = new Headers(init?.headers);
      headers.set("host", configured.host);
      return [target, { ...init, headers }];
    },
    openConnections: () => counts,
  };
}

/**
 * The pool's addresses: those of the first answer's family only, so a
 * dual-stack worker counts once. One address that the host also answers in
 * another family (`localhost`), none, or a failed lookup, is no pool: the URL
 * is used as given, so dialing the name still tries every family.
 */
async function resolveWorkers(resolve: ResolveHost, host: string): Promise<string[]> {
  try {
    const answer = await resolve(host);
    const family = answer[0]?.family;
    const addresses = [...new Set(answer.filter((a) => a.family === family).map((a) => a.address))];
    if (addresses.length > 1) return addresses;
    return answer.every((a) => a.family === family) ? addresses : [];
  } catch (err) {
    log.warn("[execution] could not resolve the agent runtime's workers; using its URL as given", {
      host,
      error: String(err),
    });
    return [];
  }
}
