import type { ClientCapabilities, ToolAnnotations } from "@modelcontextprotocol/server";
import type { ToolResult, ToolSchema } from "../run/types.ts";
import type { ServerNotification } from "./server-notifications.ts";

/** A tool with source tracking. Extends ToolSchema with a source field. */
export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: string; // which source produced it, e.g. "mcp:slack"
  /**
   * The tool's `_meta` — MCP's free-form, reverse-DNS-keyed namespace. Carries
   * host conventions and the MCP Apps UI metadata (`ui.resourceUri`, which the
   * engine reads to mount an inline panel, and `ui.visibility`).
   *
   * Distinct from {@link Tool.annotations}, which is the spec's own closed set
   * of behavioural hints. Both travel; neither is the other.
   */
  meta?: Record<string, unknown>;
  /**
   * MCP `annotations` (`ToolAnnotations`) — the spec's behavioural hints:
   * `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`,
   * `openWorldHint`.
   *
   * Hints, per the spec, and from an untrusted server: a `destructiveHint` is
   * what the tool *says* about itself, so read it to be more careful, never to
   * relax a check.
   */
  annotations?: ToolAnnotations;
  /**
   * MCP `outputSchema` — the JSON Schema a tool's `structuredContent` conforms
   * to when it declares one.
   */
  outputSchema?: Record<string, unknown>;
  /**
   * Tool-level execution metadata from the MCP spec (draft 2025-11-25).
   *
   * `taskSupport` controls task-augmentation for this tool:
   *   - `"optional"` — tool can run inline OR as a task (client decides)
   *   - `"required"` — tool MUST be invoked with task augmentation
   *   - `"forbidden"` — tool MUST NOT be invoked as a task
   *   - (absent / undefined) — same as `"forbidden"` (default)
   *
   * Only a 2025-era server lists it; the 2026-07-28 tasks extension carries no
   * per-tool marker. The engine never attaches a task on a 2025-era connection
   * (ADR-0046): an `"optional"` tool is called inline, and a `"required"` one
   * is refused before dispatch.
   */
  execution?: {
    taskSupport?: "optional" | "required" | "forbidden";
  };
}

/**
 * Project a tool onto the {@link ToolSchema} the engine, tiered surfacing and
 * the `/mcp` door consume: everything the MCP listing declared, and nothing
 * else. Handed a registry {@link Tool}, it drops the host-side routing fields
 * (`source`, `execution`) none of those callers read.
 *
 * One projection, so a field a listing carries reaches every caller at once.
 * When each caller spelled its own fields out, `annotations` and `outputSchema`
 * reached none of them.
 */
export function toToolSchema(t: ToolSchema): ToolSchema {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.meta !== undefined ? { meta: t.meta } : {}),
    ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
  };
}

/** How a source dispatches one call. */
export interface ToolExecuteOptions {
  /**
   * Make a plain inline `tools/call`, never a task-augmented one, whatever the
   * tool or the connection advertises. The host's lifecycle calls ask for this:
   * the `ai.nimblebrain/lifecycle` extension forbids task augmentation, and an
   * uninstall waits behind the call. A source with no task path ignores it.
   */
  inline?: boolean;
  /**
   * The outside client's side of the protocol, for a call `/mcp/<wsId>` makes
   * on that client's behalf (`McpCaller`). A source with no MCP connection
   * ignores it.
   */
  caller?: McpCaller;
}

/**
 * What the `/mcp/<wsId>` door forwards from the client it serves to the
 * connector, so the connector treats the call as that client's. A connector
 * decides what to ask of the client by the client's capabilities, so the call
 * carries them, and an `input_required` answer comes back to the door as it
 * is (`ToolResult.inputRequired`) for the client to answer, with no state kept
 * between rounds.
 */
export interface McpCaller {
  /** The client's capabilities, sent in this call's `_meta` envelope in place of the runtime's. */
  capabilities: ClientCapabilities;
  /** The client's answers to the connector's last `inputRequests`, on a retry. */
  inputResponses?: Record<string, unknown>;
  /** The connector's own `requestState` from the last round, echoed back unchanged. */
  requestState?: string;
  /** Called with each progress notification the connector sends for this call. */
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => void;
}

/** Pluggable tool provider. Each source manages its own lifecycle. */
export interface ToolSource {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  tools(): Promise<Tool[]>;
  /**
   * Execute a tool by its bare name (the `<source>__` prefix is stripped by
   * `ToolRegistry` before dispatch). The optional `signal` propagates
   * run-scoped cancellation — MCP sources forward it into the protocol
   * (tasks/cancel for task-augmented calls, RequestOptions for inline);
   * other sources may ignore it if their work is fast.
   *
   * Identity context flows through `runWithRequestContext`'s
   * AsyncLocalStorage; sources that need the caller's identity read it
   * there. No principal argument is threaded through.
   */
  execute(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    options?: ToolExecuteOptions,
  ): Promise<ToolResult>;
  /**
   * Subscribe to "my tool list may have changed" signals — fired when the
   * source's enumerable tool set transitions (a subprocess (re)connects after
   * a crash/slow boot, a deferred/pending-auth start completes, or the server
   * pushes a native `notifications/tools/list_changed`). Returns an
   * unsubscribe function.
   *
   * Optional: only async sources whose tool set materializes AFTER
   * construction implement it. The contract exists so callers that memoize a
   * projection of the tool list (e.g. the cross-workspace tool-list
   * aggregator) can invalidate reactively instead of polling — a source
   * becoming reachable is NOT a workspace-config change, so it can't be caught
   * by watching `workspace.json`. `ToolRegistry` is the single consumer; it
   * bridges this per-source signal to its own invalidation listener.
   */
  subscribeToolsChanged?(listener: () => void): () => void;
  /**
   * Subscribe to the server's own notifications that a host relays to the
   * server's views — the methods on `RELAYED_SERVER_NOTIFICATIONS`, with the
   * params the SDK parsed. Returns an unsubscribe function.
   *
   * Optional: only MCP-backed sources receive server notifications.
   * `ToolRegistry` is the single consumer, and a workspace registry relays
   * each to that server's views in that workspace.
   */
  subscribeServerNotifications?(listener: (notification: ServerNotification) => void): () => void;
  /**
   * `tools()` for a caller about to call one of them, recovering a lost
   * connection or session as `execute` recovers one, so a read made before a
   * call never fails where the call itself would have recovered. Throws when
   * the source still cannot list. `signal` ends a wait for a source that is
   * restarting.
   *
   * Optional: only a source with a connection to lose implements it; any
   * other answers `tools()`.
   */
  toolsForCall?(signal?: AbortSignal): Promise<Tool[]>;
}

export type { ToolResult } from "../run/types.ts";

/** Structured resource content returned by MCP resource reads. */
export interface ResourceData {
  text?: string;
  blob?: Uint8Array;
  mimeType?: string;
  /**
   * Per-content `_meta` from the MCP resource. Passed through to host-side
   * consumers so spec-defined fields like `_meta.ui.csp`, `_meta.ui.permissions`,
   * `_meta.ui.prefersBorder`, and `_meta.ui.domain` (ext-apps `io.modelcontextprotocol/ui`
   * extension) reach the iframe bridge and actually apply.
   *
   * Shape is intentionally open (`Record<string, unknown>`) because the MCP spec
   * defines `_meta` as a free-form namespace; consumers typecheck specific
   * fields at their point of use.
   */
  meta?: Record<string, unknown>;
}

/**
 * Authorization context bound to a task at creation time.
 *
 * Every per-task operation (`getTaskStatus`, `awaitToolTaskResult`,
 * `cancelTask`) checks the caller-supplied `TaskOwnerContext` against the one
 * stamped at `startToolAsTask` time. A mismatch surfaces as a
 * `TaskNotFoundError` — we deliberately do NOT distinguish "wrong owner" from
 * "no such task" to avoid leaking task-existence to unauthorized callers.
 *
 * Required: `workspaceId`. Optional: `identityId` (user) and `originApp`
 * (the app the task belongs to, which is the name of the source that runs it —
 * an app is its server). `/mcp` stamps `originApp` on every task it starts, and
 * a request an iframe scopes to one source reaches only a task stamped with
 * that source (`mcp-modern-tasks.ts`). When set on the stamped context,
 * subsequent lookups MUST supply matching values.
 */
export interface TaskOwnerContext {
  workspaceId: string;
  identityId?: string;
  originApp?: string;
}

/**
 * Error thrown by the task lookup surface when a task isn't found OR the
 * caller's `TaskOwnerContext` doesn't match the one stamped at creation.
 *
 * Unified on purpose: we don't want to leak task existence to callers who
 * don't own the task. The `/mcp` layer maps this to JSON-RPC `-32602`, as the
 * tasks extension (SEP-2663) asks.
 */
export class TaskNotFoundError extends Error {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`task not found: ${taskId}`);
    this.name = "TaskNotFoundError";
    this.taskId = taskId;
  }
}

/**
 * Error thrown when a caller tries to cancel a task that has already reached
 * a terminal state (`completed` / `failed` / `cancelled`).
 *
 * The `/mcp` layer maps this to JSON-RPC `-32602` per MCP tasks spec.
 */
export class TaskAlreadyTerminalError extends Error {
  readonly taskId: string;
  readonly status: string;
  constructor(taskId: string, status: string) {
    super(`task ${taskId} is already terminal (${status})`);
    this.name = "TaskAlreadyTerminalError";
    this.taskId = taskId;
    this.status = status;
  }
}
