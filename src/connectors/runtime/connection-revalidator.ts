/**
 * ConnectionRevalidator — the kernel's generic credential re-validation loop.
 *
 * A sibling to `HealthMonitor`, but a DISJOINT concern: `HealthMonitor` checks
 * liveness-of-PROCESS (is the transport up? restart it) over contextless
 * `McpSource` objects. This checks liveness-of-CREDENTIAL (did the upstream
 * authorization lapse?) over `ConnectorLifecycle` connections — which carry the
 * `(serverName, wsId, principalId, ref)` tuple a provider probe needs. It never
 * touches transports, restarts, or `dead`; it only flips `running →
 * reauth_required` when a provider's probe says the upstream credential is
 * definitively gone. Recovery stays the explicit user reconnect flow — the
 * revalidator never auto-promotes back to `running`.
 *
 * Provider specifics live entirely behind `ConnectionHealthProbe`
 * (`./connection-probe.ts`); this loop dispatches by `providerId` and never
 * names a vendor.
 *
 * Operational contract (an external SaaS on a timer inside the runtime
 * process — it must degrade nothing):
 *   - Runs as the scheduler job `connections.revalidate`, exclusive: two
 *     processes sweeping would double the calls against one provider account.
 *   - Bounded fan-out (concurrency cap), never `Promise.all` over the whole set.
 *   - ±20% jitter on the interval and a random first run within one interval
 *     (one provider key is shared across all tenant pods — avoid a
 *     synchronized thundering herd). The scheduler keeps sweeps from
 *     overlapping and holds a sweep to one interval, aborting its probes.
 *   - Per-sweep try/catch so one bad sweep is logged, not counted as a crash.
 *   - Anti-flap: N consecutive `credential_lost` before a flip; `indeterminate`
 *     (any API error/timeout) is a no-op that preserves the streak; `live`
 *     resets it.
 *   - Circuit breaker: if a single sweep would flip more than a threshold,
 *     abort the sweep and keep ALL state — a mass disappearance of credentials
 *     is far more likely an upstream fault than every user revoking at once.
 *
 * Multi-replica note: at `replicas: 1` (the only supported topology today)
 * per-pod re-validation is correct — each pod owns its connections' in-memory
 * state. At `replicas > 1` the job's `exclusive` needs the Leases provider, and
 * the flips need the clustered RunBus; see "Running more than one replica" in
 * `src/api/AGENTS.md`.
 */

import { log } from "../../observability/log.ts";
import type { JobHandle, Scheduler } from "../../scheduling/types.ts";
import { brokeredRef } from "./brokered.ts";
import type { ConnectionHealthProbe, ConnectionLiveness, ProbeTarget } from "./connection-probe.ts";
import type { ConnectorLifecycleManager } from "./lifecycle.ts";
import type { ConnectorInstance } from "./types.ts";

const DEFAULT_INTERVAL_MS = 300_000; // 5 min
const DEFAULT_CONCURRENCY = 8;
/** Consecutive `credential_lost` verdicts required before flipping to reauth. */
const FLIP_THRESHOLD = 2;
/** ±fraction jitter applied to every interval. */
const JITTER_FRACTION = 0.2;
/** Circuit breaker: a sweep that would flip more than max(ABS, FRACTION×checked)
 *  connections is treated as an upstream fault — abort, flip nothing. */
const FLAP_BREAKER_ABS = 5;
const FLAP_BREAKER_FRACTION = 0.5;

export interface RevalidatorOptions {
  intervalMs?: number;
  concurrency?: number;
}

/**
 * Parse the revalidator's sweep interval from env → milliseconds, or `undefined`
 * to let the revalidator fall back to `DEFAULT_INTERVAL_MS`. A non-positive /
 * unparseable value also yields `undefined` rather than a 0ms (hot-loop) or
 * negative interval.
 *
 * The cadence is generic (it paces the provider-agnostic sweep), so it reads
 * `NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS`. A blank value counts as unset.
 */
export function revalidatorIntervalMsFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  const raw = env.NB_CONNECTION_REVALIDATE_INTERVAL_SECONDS?.trim() ?? "";
  const seconds = Number.parseInt(raw, 10);
  if (!(Number.isFinite(seconds) && seconds > 0)) return undefined;
  return seconds * 1000;
}

interface Candidate {
  target: ProbeTarget;
  key: string;
}

export class ConnectionRevalidator {
  private readonly probes: Map<string, ConnectionHealthProbe>;
  private readonly intervalMs: number;
  private readonly concurrency: number;
  /** key `serverName|wsId|principalId` → consecutive credential_lost count. */
  private readonly degradedStreak = new Map<string, number>();

  constructor(
    private readonly lifecycle: ConnectorLifecycleManager,
    probes: ConnectionHealthProbe[],
    opts: RevalidatorOptions = {},
  ) {
    this.probes = new Map(probes.map((p) => [p.providerId, p]));
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  }

  /**
   * Register the sweep on `scheduler`, or nothing (null) when no probes are
   * registered (e.g. Composio not configured): the loop is dormant, not merely
   * idle. Cancel the returned handle to stop it.
   */
  schedule(scheduler: Scheduler): JobHandle | null {
    if (this.probes.size === 0) return null;
    log.info(
      `[connection-revalidator] starting (interval=${Math.floor(this.intervalMs / 1000)}s, ` +
        `providers=${[...this.probes.keys()].join(",")})`,
    );
    return scheduler.register({
      name: "connections.revalidate",
      every: this.intervalMs,
      jitter: JITTER_FRACTION,
      // A random first offset within one interval, so pods don't align on boot.
      atBoot: { delayMs: 0, spreadMs: this.intervalMs },
      deadlineMs: this.intervalMs,
      exclusive: true,
      run: ({ signal }) => this.sweep(signal),
    });
  }

  /** One re-validation pass. Public for tests; the job calls it. */
  async sweep(signal?: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    try {
      const targets = this.collectTargets();
      if (targets.length === 0) return;

      const { verdicts, errors } = await this.runProbes(targets, signal);
      const candidates = this.updateStreaks(targets, verdicts);
      const flipped = this.applyCandidates(candidates, targets.length);

      log.info(
        `[connection-revalidator] swept checked=${targets.length} ` +
          `lost=${candidates.length} flipped=${flipped} errors=${errors} ` +
          `durationMs=${Date.now() - startedAt}`,
      );
    } catch (err) {
      log.warn(
        `[connection-revalidator] sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Probe every target under the concurrency cap; returns per-index verdicts and the probe-error count. */
  private async runProbes(
    targets: ProbeTarget[],
    signal: AbortSignal | undefined,
  ): Promise<{ verdicts: ConnectionLiveness[]; errors: number }> {
    const verdicts = new Array<ConnectionLiveness>(targets.length);
    let errors = 0;
    await this.forEachBounded(targets, async (t, i) => {
      const probe = this.probes.get(brokeredRef(t.ref)?.provider ?? "");
      if (!probe) {
        verdicts[i] = "indeterminate";
        return;
      }
      const v = await probe.probe(t, signal ?? neverAbort());
      verdicts[i] = v;
      if (v === "indeterminate") errors++;
    });
    return { verdicts, errors };
  }

  /** Fold verdicts into the anti-flap streak map and prune vanished keys; returns threshold-crossing connections. */
  private updateStreaks(targets: ProbeTarget[], verdicts: ConnectionLiveness[]): Candidate[] {
    const seen = new Set<string>();
    const candidates: Candidate[] = [];
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i] as ProbeTarget;
      const key = streakKey(t);
      seen.add(key);
      if (this.recordVerdict(key, verdicts[i])) candidates.push({ target: t, key });
    }
    // Drop streaks for connections no longer present/running — keep the map bounded.
    this.pruneStreaks(seen);
    return candidates;
  }

  /** Apply one verdict to a connection's streak; true once it reaches the flip threshold. */
  private recordVerdict(key: string, verdict: ConnectionLiveness | undefined): boolean {
    if (verdict === "live") {
      this.degradedStreak.delete(key);
      return false;
    }
    if (verdict === "credential_lost") {
      const next = (this.degradedStreak.get(key) ?? 0) + 1;
      this.degradedStreak.set(key, next);
      return next >= FLIP_THRESHOLD;
    }
    // indeterminate (or unset): leave the streak untouched (preserve across one bad sweep).
    return false;
  }

  /** Drop streaks for connections no longer present/running — keeps the map bounded. */
  private pruneStreaks(seen: Set<string>): void {
    for (const key of this.degradedStreak.keys()) {
      if (!seen.has(key)) this.degradedStreak.delete(key);
    }
  }

  /** Flip threshold-crossing candidates; a mass flip trips the breaker (flip nothing, reset streaks). */
  private applyCandidates(candidates: Candidate[], checked: number): number {
    // Circuit breaker: a mass flip is more likely an upstream fault than a
    // real mass revocation. Abort the sweep, flip nothing, and reset the
    // candidates' streaks so they must re-confirm from scratch.
    const breakerLimit = Math.max(FLAP_BREAKER_ABS, Math.ceil(checked * FLAP_BREAKER_FRACTION));
    if (candidates.length > breakerLimit) {
      for (const c of candidates) this.degradedStreak.delete(c.key);
      log.error(
        `[connection-revalidator] FLAP STORM: ${candidates.length}/${checked} connections ` +
          `would flip to reauth_required in one sweep — aborting, keeping all state (likely an ` +
          `upstream provider fault, not mass revocation). Streaks reset.`,
      );
      return 0;
    }
    let flipped = 0;
    for (const c of candidates) {
      if (this.flip(c)) flipped++;
    }
    return flipped;
  }

  /** Apply one flip. Re-checks the connection is STILL running at flip time —
   *  `recordConnectionStateChange` races a concurrent user-initiated reconnect,
   *  and we must never clobber a fresh `pending_auth`/`running`. */
  private flip(c: Candidate): boolean {
    const { serverName, wsId, principalId } = c.target;
    const inst = this.lifecycle.getInstance(serverName, wsId);
    const state = inst?.connections?.get(principalId)?.state ?? inst?.state;
    if (state !== "running") {
      this.degradedStreak.delete(c.key);
      return false;
    }
    this.lifecycle.recordConnectionStateChange(serverName, wsId, principalId, "reauth_required");
    this.degradedStreak.delete(c.key); // no longer running → won't be re-probed
    log.warn(
      `[connection-revalidator] flip ${serverName} (ws=${wsId}, principal=${principalId}) ` +
        `running → reauth_required: upstream credential gone (${FLIP_THRESHOLD} consecutive checks)`,
    );
    return true;
  }

  /** Enumerate `running` connections whose provider has a registered probe. */
  private collectTargets(): ProbeTarget[] {
    const out: ProbeTarget[] = [];
    for (const inst of this.lifecycle.getInstances()) {
      out.push(...this.instanceTargets(inst));
    }
    return out;
  }

  /** `running` probe targets for one instance — empty when its provider has no registered probe. */
  private instanceTargets(inst: ConnectorInstance): ProbeTarget[] {
    const ref = inst.ref;
    const providerId = brokeredRef(ref)?.provider ?? null;
    if (!providerId || !this.probes.has(providerId) || !ref) return [];

    const conns = inst.connections;
    if (conns && conns.size > 0) {
      const out: ProbeTarget[] = [];
      for (const conn of conns.values()) {
        if (conn.state === "running") {
          out.push({
            serverName: inst.serverName,
            wsId: inst.wsId,
            principalId: conn.principalId,
            ref,
          });
        }
      }
      return out;
    }
    if (inst.state === "running") {
      // No per-principal map (shouldn't happen for a running URL connector) —
      // fall back to the workspace principal.
      return [{ serverName: inst.serverName, wsId: inst.wsId, principalId: "_workspace", ref }];
    }
    return [];
  }

  /** Bounded worker pool — inlined to avoid a connectors→runtime import cycle. */
  private async forEachBounded(
    items: ProbeTarget[],
    worker: (item: ProbeTarget, index: number) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return;
    const limit = Math.min(this.concurrency, items.length);
    let cursor = 0;
    const runners = Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) return;
        await worker(items[idx] as ProbeTarget, idx);
      }
    });
    await Promise.all(runners);
  }
}

function streakKey(t: ProbeTarget): string {
  return `${t.serverName}|${t.wsId}|${t.principalId}`;
}

/** An AbortSignal that never fires — for a sweep called with none (tests). */
function neverAbort(): AbortSignal {
  return new AbortController().signal;
}
