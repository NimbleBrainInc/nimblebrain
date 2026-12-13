import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { EngineEvent, EngineEventType, EventSink } from "../engine/types.ts";
import { log } from "../observability/log.ts";

/** Event types that belong in the workspace log. */
const WORKSPACE_EVENTS = new Set<EngineEventType>([
  "connector.installed",
  "connector.uninstalled",
  "config.changed",
  "skill.created",
  "skill.updated",
  "skill.deleted",
  "bridge.tool.done",
  "http.error",
  "audit.auth_failure",
  "audit.permission_denied",
  // Every secret the platform presents on a tenant's behalf, by scope and key.
  // The workspace log is where an operator answers "what read this key, and
  // when" — the question a credential store exists to be able to answer.
  "audit.credential_read",
  // And every secret the platform could NOT open. A failed open is either
  // tampering or a key that went missing, and both are answered from the same
  // log as the reads — an operator asking "why did this connector stop" needs
  // the two lines side by side.
  "audit.credential_seal_failure",
  // A dispatch made from stored configuration has no session, no transcript and
  // no run result — this line is the only place it appears.
  "audit.unattended_dispatch",
  // Every call to a tool a connector reserves for workspace admins, and who
  // made it. The connector cannot record the person, so this is where "who
  // changed that setting" is answered.
  "audit.admin_tool_call",
  // A held call and the person's decision on it: who approved what, and what it
  // came to, outlive the conversation that holds the request.
  "audit.tool_approval",
  // Who turned a tool on, off, or to ask: the setting holds no history of its own.
  "audit.tool_policy_changed",
  // Tool-list mutations are workspace-level signal: billing wants per-workspace
  // tool-usage rollups, policy hooks want to know what surface area tenants
  // are exercising. Volume is bounded by the LRU cap (typically 0-3 events
  // per turn).
  "tool.promoted",
  "tool.released",
  // The inbox prunes at 90 days; this line is what survives it. An item that
  // reached a workspace and was routed to a human is the kind of thing an
  // operator asks about long after the item itself is gone.
  "notification.created",
]);

export interface WorkspaceLogConfig {
  /** Base log directory. Workspace logs go to `{dir}/workspace/`. */
  dir: string;
  /** Auto-delete log files older than this many days. No cleanup when omitted. */
  retentionDays?: number;
}

/**
 * Workspace-level JSONL event sink with daily log file rolling.
 *
 * Writes one JSON object per line to `{dir}/workspace/YYYY-MM-DD.jsonl`.
 * Only workspace and audit events are written. All other events are silently ignored.
 */
export class WorkspaceLogSink implements EventSink {
  private dir: string;
  /** Set on the first write failure of an episode; a later success clears it. */
  private writeWarned = false;

  constructor(config: WorkspaceLogConfig) {
    this.dir = join(config.dir, "workspace");
    mkdirSync(this.dir, { recursive: true });

    if (config.retentionDays != null) {
      this.cleanExpiredLogs(config.retentionDays);
    }
  }

  emit(event: EngineEvent): void {
    if (!WORKSPACE_EVENTS.has(event.type)) return;

    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      event: event.type,
      ...event.data,
    };

    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const filename = `${today}.jsonl`;
    try {
      appendFileSync(join(this.dir, filename), `${JSON.stringify(record)}\n`);
      this.writeWarned = false;
    } catch (err) {
      // Best-effort logging: a write failure (disk full, perms, or a detached
      // turn emitting after the workdir was torn down) must never throw into
      // the event-emit path and crash the caller. Surface the first failure of
      // an episode so operators see disk/perms incidents; suppress until a
      // subsequent success re-arms.
      if (!this.writeWarned) {
        this.writeWarned = true;
        log.warn(
          `[workspace-log-sink] write to ${this.dir} failed (further failures suppressed until recovery)`,
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
  }

  /** No-op — kept for API compatibility. Writes are synchronous. */
  close(): void {
    // Writes use appendFileSync, so there's nothing to flush or close.
  }

  /** Remove log files older than the retention threshold. */
  private cleanExpiredLogs(retentionDays: number): void {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);
    const cutoffDate = cutoff.toISOString().slice(0, 10);

    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch {
      return;
    }

    for (const file of files) {
      const match = file.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (!match) continue;
      const fileDate = match[1]!;
      if (fileDate < cutoffDate) {
        try {
          unlinkSync(join(this.dir, file));
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }
}
