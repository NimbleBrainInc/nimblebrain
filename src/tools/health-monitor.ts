import type { ConnectorHealthPayload } from "../engine/schemas/events.ts";
import type { EventSink } from "../engine/types.ts";
import type { JobHandle, Scheduler } from "../scheduling/types.ts";
import type { McpSource } from "./mcp-source.ts";

/**
 * What the monitor is doing with one source. `awaiting_reconnect` is a source
 * whose connection needs the user's Reconnect (`awaitingReconnect`): the
 * monitor leaves it alone, since no restart can replace a rejected credential,
 * and it is not counted as down. It is not `dead`, which is terminal: the same
 * source object can return to `running` (a broker's Reconnect keeps it), and
 * the monitor then handles it as usual.
 */
export type ProcessLiveness = "healthy" | "restarting" | "cooldown" | "awaiting_reconnect" | "dead";

export interface ConnectorHealth {
  name: string;
  state: ProcessLiveness;
  uptime: number | null;
  restartCount: number;
}

interface ConnectorRecord {
  source: McpSource;
  state: ProcessLiveness;
  restartCount: number;
  /**
   * Epoch ms until which a crashed source is in slow-re-probe cooldown (its
   * quick-retry budget spent). Null when not cooling. A check skips a cooling
   * source until the window elapses, then resumes the restart burst.
   */
  cooldownUntil: number | null;
}

/**
 * Quick-retry budget for a crashed source. After this many CONSECUTIVE fast
 * restart attempts fail, the source backs off to a slow re-probe
 * (`DEFAULT_COOLDOWN_MS`) — it is NOT abandoned. A transient upstream outage
 * (rate-limit, brief 5xx window) can outlast the burst and still recover, so
 * exhausting the budget is never terminal. The only terminal state is a
 * deliberate teardown (`isStopped()`).
 */
const MAX_RESTARTS = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_CHECK_INTERVAL_MS = 30_000;
/**
 * How long a crashed source waits, after spending its quick-retry budget,
 * before the next burst of restart attempts. Bounds the re-probe rate against a
 * persistently-down upstream while still self-healing within one cooldown of
 * the upstream recovering.
 */
const DEFAULT_COOLDOWN_MS = 300_000;
/**
 * How long one check may take before its run counts as an overrun: past a
 * full restart burst on one source (the longest backoff wait, then the
 * restart itself), since sources are checked together.
 */
const CHECK_DEADLINE_MS = 120_000;

export interface HealthMonitorOptions {
  checkIntervalMs?: number;
  baseDelayMs?: number;
  cooldownMs?: number;
  /**
   * Whether a source's connection is waiting on the user's Reconnect. The
   * lifecycle owns that answer (credential state, which outlives a restart);
   * this monitor owns transport liveness only, so it asks rather than infers.
   * Read on every check and status read. Absent, no source is waiting.
   */
  awaitingReconnect?: (source: McpSource) => boolean;
}

/**
 * Monitors MCP subprocess/transport health and keeps down sources alive:
 * exponential-backoff restart bursts, then a slow re-probe cooldown so a
 * transient upstream outage self-heals instead of bricking the connector. Only
 * a deliberate teardown (`isStopped()`) is terminal.
 *
 * The check runs as the scheduler job `connectors.health` ({@link schedule}),
 * every `checkIntervalMs` with no jitter, first one interval after it is
 * scheduled. Not exclusive: each process heals its own sources.
 */
export class HealthMonitor {
  /** One record per live source object, keyed by identity: the same bundle in
   *  two workspaces is two sources with one name, each healed on its own. */
  private records = new Map<McpSource, ConnectorRecord>();
  private checkIntervalMs: number;
  private baseDelayMs: number;
  private cooldownMs: number;
  private awaitingReconnect: (source: McpSource) => boolean;

  /**
   * `sources` is read on every check and status read, not once: the set of
   * live sources changes after boot (a connector installed, a workspace created,
   * a source rebuilt by a reconnect), and a source the monitor does not see is
   * never healed and never counted in `nb_connector_unhealthy`.
   */
  constructor(
    private sources: () => readonly McpSource[],
    private eventSink: EventSink,
    opts: HealthMonitorOptions = {},
  ) {
    this.checkIntervalMs = opts.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.baseDelayMs = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.awaitingReconnect = opts.awaitingReconnect ?? (() => false);
    this.syncRecords();
  }

  /**
   * Match `records` to the current sources: keep the record (and its backoff
   * state) of a source still present, seed one for a new source, and drop the
   * record of a source no longer listed, such as one uninstalled or replaced by
   * a reconnect.
   */
  private syncRecords(): void {
    const next = new Map<McpSource, ConnectorRecord>();
    for (const source of this.sources()) {
      next.set(
        source,
        this.records.get(source) ?? {
          source,
          // Seed from the source, not an optimistic constant. A source can be
          // registered and already down before the monitor ever sees it — a boot
          // start that failed. Assuming `healthy` made those read healthy, and kept
          // them out of `nb_connector_unhealthy`, until the first sweep a full interval
          // later. (A source awaiting interactive auth is NOT such a case: it parks
          // with transport and client set, so `isAlive()` is true and it seeds
          // healthy either way.) A source waiting on Reconnect is not down.
          state: this.awaitingReconnect(source)
            ? "awaiting_reconnect"
            : source.isAlive()
              ? "healthy"
              : "restarting",
          restartCount: 0,
          cooldownUntil: null,
        },
      );
    }
    this.records = next;
  }

  /** Register the periodic check on `scheduler`; cancel the returned handle to stop it. */
  schedule(scheduler: Scheduler): JobHandle {
    return scheduler.register({
      name: "connectors.health",
      every: this.checkIntervalMs,
      jitter: 0,
      deadlineMs: CHECK_DEADLINE_MS,
      run: () => this.check(),
    });
  }

  /** Run a single health check across all connectors. */
  async check(): Promise<void> {
    this.syncRecords();
    await Promise.all([...this.records.values()].map((record) => this.checkOne(record)));
  }

  /**
   * Get per-connector health info. A source waiting on Reconnect reads so from
   * the moment its connection does, not from the next check, so the
   * `nb_connector_unhealthy` gauge never counts it.
   */
  getStatus(): ConnectorHealth[] {
    this.syncRecords();
    return [...this.records.values()].map((r) => ({
      name: r.source.name,
      state:
        r.state !== "dead" && this.awaitingReconnect(r.source) ? "awaiting_reconnect" : r.state,
      uptime: r.source.uptime(),
      restartCount: r.restartCount,
    }));
  }

  private async checkOne(record: ConnectorRecord): Promise<void> {
    // `dead` is terminal and reachable ONLY via deliberate teardown
    // (`isStopped()` below). A crashed source is never left here — it backs off
    // to the `cooldown` slow re-probe — so this early-out never strands a
    // recoverable source.
    if (record.state === "dead") return;

    // The connection needs the user's Reconnect: its credential was rejected,
    // so a restart would fail the same way, and each attempt is another refused
    // refresh against the vendor. Leave the source and its backoff as they are.
    // Not sticky: the answer is re-read every check, and once the connection is
    // `running` again (a broker's Reconnect keeps this source) the checks below
    // resume.
    if (this.awaitingReconnect(record.source)) {
      record.state = "awaiting_reconnect";
      return;
    }

    // Alive sources need no restart. Clear any cooldown, mark healthy, and (after
    // sustained uptime) reset the backoff counter for the next crash episode —
    // covers a source that self-healed out of band (inline recovery) as well as
    // one the monitor just restarted.
    if (record.source.isAlive()) {
      record.state = "healthy";
      record.cooldownUntil = null;
      this.resetBackoffIfRecovered(record);
      return;
    }

    // A source that was deliberately stopped via `stop()` (a teardown /
    // disconnect — e.g. a user-initiated `startAuth` tears the old source out
    // of the registry and builds a fresh provider+source) is terminal for the
    // monitor. Its record goes at the next sync once it leaves the registry, but
    // a check can still reach it before then. Reconnecting
    // it would run its STALE provider's refresh, whose failure makes the SDK
    // delete the SHARED on-disk credentials (tokens/client/identity in the same
    // wsId/serverName dir) the fresh flow depends on, and flip the connection to
    // `reauth_required` over a live `pending_auth`. Mark it dead and leave it
    // alone. A self-dropped transport (idle close, network blip) leaves
    // `isStopped()` false and still reconnects below.
    if (record.source.isStopped()) {
      record.state = "dead";
      return;
    }

    // Slow-re-probe cooldown: the quick-retry budget was spent on an earlier
    // sweep and the window hasn't elapsed — skip so a persistently-throttling
    // upstream isn't hammered. Once it passes, fall through and resume the burst.
    if (record.cooldownUntil !== null && Date.now() < record.cooldownUntil) return;
    record.cooldownUntil = null;

    const remote = isRemoteSource(record.source);

    // Source is down — emit crashed event
    this.emitConnectorEvent(record, "connector.crashed", remote);

    // Quick-retry budget spent. NOT terminal: a transient upstream outage
    // (rate-limit, brief 5xx window) can outlast the burst and still recover.
    // Back off to a slow re-probe — reset the counter and gate the next burst
    // behind the cooldown window — so we keep trying at a bounded rate until the
    // source recovers or is deliberately stopped. No terminal event is emitted
    // here: a crash never ends here, and deliberate teardown is handled above.
    if (record.restartCount >= MAX_RESTARTS) {
      record.state = "cooldown";
      record.cooldownUntil = Date.now() + this.cooldownMs;
      record.restartCount = 0;
      this.emitConnectorEvent(record, "connector.cooldown", remote, { retryInMs: this.cooldownMs });
      return;
    }

    await this.attemptRestart(record, remote);
  }

  /**
   * Clear the consecutive-failure counter once a recovered source has
   * sustained a full check interval of uptime.
   */
  private resetBackoffIfRecovered(record: ConnectorRecord): void {
    // `MAX_RESTARTS` must bound CONSECUTIVE failures, not lifetime drops, and
    // the exponential backoff must start fresh for the next independent crash
    // episode. Without this, a remote connector that periodically drops and
    // cleanly reconnects (e.g. a server that idle-closes long-lived streams)
    // accrues restarts across its whole life and is wrongly forced into the
    // slow-re-probe cooldown after `MAX_RESTARTS` total drops despite every
    // reconnect succeeding. The reset is gated on SUSTAINED uptime, not a single
    // successful reconnect, on purpose: a source that recovers then immediately
    // re-drops never earns the reset, so it still escalates to `cooldown`
    // instead of bursting forever at the base delay.
    if (record.restartCount === 0) return;
    const uptime = record.source.uptime();
    if (uptime !== null && uptime >= this.checkIntervalMs) {
      record.restartCount = 0;
    }
  }

  /** Restart a downed source after exponential backoff, updating state on the outcome. */
  private async attemptRestart(record: ConnectorRecord, remote: boolean): Promise<void> {
    record.state = "restarting";
    const delay = this.baseDelayMs * 2 ** record.restartCount;
    record.restartCount++;

    this.emitConnectorEvent(record, "connector.restarting", remote, {
      attempt: record.restartCount,
      delayMs: delay,
    });

    await sleep(delay);

    // A disconnect can land during the backoff. Its source is terminal even
    // though this check admitted it before sleeping.
    if (record.source.isStopped()) {
      record.state = "dead";
      return;
    }

    // Remote sources reconnect via a transport stop+start cycle; in-process
    // sources restart their linked server pair.
    const ok = remote ? await this.reconnectRemote(record.source) : await record.source.restart();

    if (ok) {
      record.state = "healthy";
      this.emitConnectorEvent(record, "connector.recovered", remote);
    } else {
      // A stop during the cycle is terminal; only a failed reconnect retries.
      record.state = record.source.isStopped() ? "dead" : "restarting";
    }
  }

  /** Emit a `connector.health` event for a connector, flagging remote sources. */
  private emitConnectorEvent(
    record: ConnectorRecord,
    event: ConnectorHealthPayload["event"],
    remote: boolean,
    extra: Pick<ConnectorHealthPayload, "retryInMs" | "attempt" | "delayMs"> = {},
  ): void {
    this.eventSink.emit({
      type: "connector.health",
      data: {
        source: record.source.name,
        event,
        ...extra,
        ...(remote ? { remote: true } : {}),
      },
    });
  }

  /**
   * Reconnect a remote source. Routes through `restart()` (→ tryRestart) so a
   * HealthMonitor tick shares the source's in-flight-restart guard with inline
   * session recovery (readResource / callTool) — otherwise the two could fire
   * concurrent stop()/start() cycles on the same source after a roll.
   * `restart()` never throws: it returns false and emits `source.restart_failed`.
   */
  private async reconnectRemote(source: McpSource): Promise<boolean> {
    return source.restart();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Whether a source connects to a remote server. The `typeof` guard reads a
 * stand-in source that lacks `isRemote` (a test double) as local.
 */
function isRemoteSource(source: McpSource): boolean {
  if (typeof source.isRemote === "function") {
    return source.isRemote();
  }
  return false;
}
