/**
 * The servers the kernel binds to the contracts it consumes (ADR-0076): each
 * started from its plugin's `mcp.json`, held as one MCP connection, and
 * reached two ways.
 *
 * - **The kernel's own contract client** (`BoundServer.call`) presents
 *   `host`. It alone can: the scope it runs calls under lives in this module
 *   and nothing exports it. It holds every answer to the tool's output schema
 *   in the contract document (`contract-answers.ts`), whoever implements it.
 * - **Everything else** reaches the server through its tool source
 *   (`BoundServer.source`): agents through the ToolRouter, MCP clients at the
 *   door, MCP Apps through the bridge. Each request presents `person`, with
 *   the workspace, owner and conversation the runtime verified for it. The
 *   source never lists the contract's private tools and refuses to call them.
 *
 * Every request to the server passes through one transport `send`, which sets
 * `params._meta["ai.nimblebrain/context"]` after every other `_meta` merge and
 * overwrites whatever a caller put there (`contracts/host-context/CONTEXT.md`).
 * Every request carries `now`, the host's clock as it is sent, and
 * `contractVersion`, the version of the contract the kernel binds the server
 * under (§8). A `person` call made inside an unattended run carries
 * `unattended: true` (§7).
 *
 * The same transport records run consent (§6): the answer to a successful
 * `person` call to a tool the contract document marks with a `consent`, with a
 * workspace and an owner, outside any run, and whose arguments state the tools,
 * is held until the host has written its own record of the subject the result
 * names, the call's owner and the stated tools. Nothing here names a contract:
 * the scope and the pointers come from the document.
 *
 * Every request also carries the active span's W3C `traceparent` at
 * `params._meta.traceparent`, beside the host context, so a server can join the trace.
 *
 * Every kernel call has a deadline and is one `contract.call` span
 * (`contract-calls.ts`). A server that times out {@link TIMEOUTS_BEFORE_RESTART}
 * times in a row is alive and not answering, so its connection is closed and the
 * supervisor restarts it. Its stderr is logged line by line (`stderr-lines.ts`).
 *
 * A server whose connection closes unexpectedly is restarted by its supervisor
 * with backoff ({@link restartDelayMs}); a deliberate stop never is. Whatever
 * restarts it, a new connection is announced to `onReconnected` listeners,
 * since a restarted server holds none of the old connection's subscriptions.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import type { Transport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { EventSink, ToolResult } from "../engine/types.ts";
import { currentTraceparent } from "../observability/index.ts";
import { log } from "../observability/log.ts";
import type { RunConsent, RunConsentKey } from "../providers/consent/types.ts";
import { getRequestContext } from "../runtime/request-context.ts";
import { KNOWN_CONSENT_SCOPES, type RunConsentLedger } from "../runtime/run-consent.ts";
import { CONTRACT_SOURCE_NAMES } from "../tools/identity-sources.ts";
import { type CallConductor, McpSource } from "../tools/mcp-source.ts";
import { ContractToolError, contractSchemas } from "./contract-answers.ts";
import {
  ContractCallAbortedError,
  type ContractCallOptions,
  ContractCallTimeoutError,
  ContractServerUnavailableError,
  callDeadlineMs,
  callEndedBy,
  TIMEOUTS_BEFORE_RESTART,
  tracedContractCall,
} from "./contract-calls.ts";
import type { ConsentPointers, ContractBinding } from "./contracts.ts";
import type { ResolvedPlugins } from "./index.ts";
import { type CallLoader, type CallLoaders, loadedUris } from "./loads.ts";
import { logStderr } from "./stderr-lines.ts";

/** Where a request carries its host context. */
export const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";

/** Where a request carries the caller's W3C trace context (the MCP `_meta` key, SEP-414). */
export const TRACEPARENT_META_KEY = "traceparent";

/** The host context (`schemas/host-context/v1/host-context.schema.json`). */
export interface HostContext {
  principal: "host" | "person";
  workspaceId?: string;
  ownerId?: string;
  conversationId?: string;
  /** The unattended run the call is made inside, or that a host call is made for. */
  runId?: string;
  /** True on every call made inside an unattended run. */
  unattended?: boolean;
  /** The host's clock when it sent the request, RFC 3339 in UTC; stamped on every request. */
  now?: string;
  /** The version of the contract the host binds the server under; stamped on every request. */
  contractVersion?: string;
}

/**
 * The scope the kernel's own contract calls are walled to: a workspace, an
 * owner where the tool has one, and the chat turn or run the call is made for,
 * which attribute and grant nothing.
 */
export interface HostScope {
  workspaceId: string;
  ownerId?: string;
  conversationId?: string;
  runId?: string;
}

/**
 * Where a binding's transfer URLs may point (`contracts/files/CONTRACT.md` §7,
 * §10): its own server's origin when the runtime reaches it by URL, the origins
 * the operator lists for it, and loopback when the runtime starts it over stdio.
 */
export interface TransferDestinations {
  /** The origin of the binding's server URL, or null for a server the runtime starts. */
  serverOrigin: string | null;
  /** The operator's `transferOrigins` for the plugin, each `URL.origin`. */
  listed: readonly string[];
  /** Whether a literal loopback address on any port is a destination: a stdio binding's. */
  loopback: boolean;
}

/**
 * The host's refusal of a call to a bound server, by contract, before it is
 * sent: a reason, or null to send it. It sees the call's scope (a host call's,
 * or the person call's workspace from the request context).
 */
export type CallGuard = (tool: string, workspaceId: string | undefined) => string | null;

/** A person's call to a consent-marked tool, as the host records consent after its success. */
export interface ConsentCall {
  tool: string;
  args: Record<string, unknown>;
  workspaceId: string;
  ownerId: string;
}

/** What the transport needs to record consent: each consent-marked tool's pointers, and the recorder. */
export interface ConsentRecording {
  marks: Readonly<Record<string, ConsentPointers>>;
  /** A consent-marked call is being sent; returns its settle (see `RunConsentLedger.saving`). */
  saving(call: ConsentCall): () => void;
  /** Record consent for a call's successful result; resolves once written, or at once when none is due. */
  record(call: ConsentCall, result: Record<string, unknown>): Promise<void>;
}

/** The value a JSON Pointer (RFC 6901) names in `value`, or undefined when it names none. */
export function pointerValue(value: unknown, pointer: string): unknown {
  if (pointer === "") return value;
  if (!pointer.startsWith("/")) return undefined;
  let at: unknown = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/**
 * The record a successful result of `call` makes, or null when it makes none (host-context
 * §6): the arguments state the tools (a non-empty array of non-empty strings at
 * `statedTools`), and the result holds a non-empty string at `subject`. A call that states no
 * tools changed nothing consent covers, so the record before still stands. The tools recorded
 * are the stated ones, never the result's, so a server cannot widen what the person said.
 */
export function consentRecord(
  contract: string,
  pointers: ConsentPointers,
  call: ConsentCall,
  structured: unknown,
): { key: RunConsentKey; consent: RunConsent } | null {
  const stated = pointerValue(call.args, pointers.statedTools);
  if (!Array.isArray(stated) || stated.length === 0 || !stated.every(isText)) return null;
  const subject = pointerValue(structured, pointers.subject);
  if (!isText(subject)) return null;
  return {
    key: { contract, workspaceId: call.workspaceId, ownerId: call.ownerId, subject },
    consent: { tools: [...stated] },
  };
}

/** Why a contract's consent markings cannot bind here (a scope this host does not know), or null. */
export function unknownConsentScope(
  marks: Readonly<Record<string, ConsentPointers>>,
): string | null {
  for (const [tool, pointers] of Object.entries(marks)) {
    if (!KNOWN_CONSENT_SCOPES.has(pointers.scope)) {
      return `${tool}'s consent marking names scope "${pointers.scope}", which this runtime does not know`;
    }
  }
  return null;
}

/**
 * The recorder of a binding's run consent (host-context §6): after a successful person call to
 * a consent-marked tool that stated its tools, write the record its result names, through the
 * ledger, which a run of that work reads. Writes are not ordered: a record is a replace, and a
 * run reaches only tools in both the record and its work, so the later of two saves of one
 * subject can only leave a run narrower than its owner stated, never wider.
 */
export function consentRecorder(opts: {
  contract: string;
  marks: Readonly<Record<string, ConsentPointers>>;
  ledger: RunConsentLedger;
}): ConsentRecording {
  const { contract, marks, ledger } = opts;
  return {
    marks,
    saving: (call) => ledger.saving(contract, call.workspaceId),
    async record(call, result) {
      const pointers = marks[call.tool];
      const made = pointers
        ? consentRecord(contract, pointers, call, result.structuredContent)
        : null;
      // No tools stated, or no subject in the result.
      if (!made) return;
      await ledger.record(made.key, made.consent);
    },
  };
}

/** A server bound to a contract, started and connected. */
export interface BoundServer {
  contract: string;
  plugin: string;
  /** The version of the contract this kernel consumes: the `contractVersion` every request carries. */
  hostVersion: string;
  /** The tool source agents, the door and the bridge reach the server through; it presents `person`. */
  source: McpSource;
  /** The contract's tools no call made inside an unattended run reaches, by bare name. */
  unattendedRefused: ReadonlySet<string>;
  /** The contract's private tools, which only the kernel calls, by bare name. */
  privateTools: ReadonlySet<string>;
  /** Where the binding's transfer URLs may point. */
  transferDestinations: TransferDestinations;
  /**
   * The kernel's own call: presents `host` in `scope`, and answers the tool's
   * `structuredContent` once it holds to the tool's output schema in the contract
   * document. Throws {@link ContractToolError} on a tool error, and
   * `AnswerInvalidError` (`answer_invalid`) on an answer outside that schema.
   * Bounded by `opts.deadlineMs` (else `CONTRACT_CALL_DEADLINE_MS`) and `opts.signal`:
   * past either the request is cancelled and the call throws
   * `ContractCallTimeoutError` (the deadline, or a signal aborted by its caller's
   * deadline) or `ContractCallAbortedError` (any other abort).
   */
  call(
    tool: string,
    args: Record<string, unknown>,
    scope: HostScope,
    opts?: ContractCallOptions,
  ): Promise<Record<string, unknown>>;
  /**
   * Ask the server, as `host` in `scope`, to push `notifications/resources/updated`
   * for `uri` on its current connection: a `subscriptions/listen` of its own on a
   * 2026-07-28 connection, `resources/subscribe` on a 2025-era one. Resolves with
   * a close function, or null when the server cannot (not running, no
   * `resources.subscribe`, refused). A restarted server holds no subscription, so
   * a caller watches again when {@link connection} changes.
   */
  watch(uri: string, scope: HostScope): Promise<(() => Promise<void>) | null>;
  /** An identity for the server's current connection, which changes when it restarts. */
  connection(): object | null;
  /**
   * Listen for the server coming back on a new connection after it exited, whatever
   * restarted it; returns an unsubscribe. A listener watches again what it watched.
   */
  onReconnected(listener: () => void): () => void;
}

/**
 * How long the supervisor waits before restarting a server that exited, by how many
 * times in a row it has exited or failed to start (1 for the first): doubling from
 * half a second to a 30 s ceiling. A connection that stayed up {@link STABLE_UPTIME_MS}
 * resets the count, so a server that crashes once a day waits half a second each time.
 */
export function restartDelayMs(strike: number): number {
  return Math.min(500 * 2 ** Math.max(0, strike - 1), 30_000);
}

/** How long a connection must stay up for its next exit to count as the first in a row. */
export const STABLE_UPTIME_MS = 60_000;

/**
 * The most restarts the supervisor attempts in a row before it leaves the server to
 * the next call that needs it (the lazy restart in {@link BoundServer.call}).
 */
export const MAX_SUPERVISED_RESTARTS = 8;

/** What the supervisor needs of the source it restarts. */
export interface RestartTarget {
  /** Stopped deliberately, so never restarted. */
  isStopped(): boolean;
  isAlive(): boolean;
  restart(): Promise<boolean>;
}

/**
 * Restart `target` with backoff each time it exits. `exited` reports an exit and
 * `connected` a successful connect. The count of exits in a row resets only when the
 * connection that exited had stayed up {@link STABLE_UPTIME_MS}; a restart that fails
 * adds to it, so a server that never comes back stops being retried after
 * {@link MAX_SUPERVISED_RESTARTS}.
 */
export function superviseRestarts(
  name: string,
  target: RestartTarget,
): { exited(): void; connected(): void } {
  let strikes = 0;
  let connectedAt: number | null = null;
  let pending: ReturnType<typeof setTimeout> | null = null;
  const exited = () => {
    if (pending || target.isStopped()) return;
    if (connectedAt !== null && Date.now() - connectedAt >= STABLE_UPTIME_MS) strikes = 0;
    connectedAt = null;
    strikes += 1;
    if (strikes > MAX_SUPERVISED_RESTARTS) {
      log.error(
        `[plugins] ${name} exited ${MAX_SUPERVISED_RESTARTS} times in a row; the next call that needs it starts it`,
      );
      return;
    }
    const delay = restartDelayMs(strikes);
    log.warn(`[plugins] ${name} exited; restarting in ${delay} ms (attempt ${strikes})`);
    pending = setTimeout(() => {
      pending = null;
      // Shut down while waiting, or already back through another path.
      if (target.isStopped() || target.isAlive()) return;
      void target.restart().then((ok) => {
        if (!ok && !target.isStopped()) exited();
      });
    }, delay);
    pending.unref?.();
  };
  return {
    exited,
    connected() {
      connectedAt = Date.now();
    },
  };
}

/** The scope of the kernel's own contract call in flight. Never exported. */
const hostCalls = new AsyncLocalStorage<HostScope>();

/**
 * The context of the request being sent now: `host` inside the kernel's own
 * contract client, `person` otherwise, with only the dimensions the runtime
 * verified (the request's workspace, its signed-in identity, the turn's
 * conversation).
 */
function currentContext(): HostContext {
  const host = hostCalls.getStore();
  if (host) {
    return {
      principal: "host",
      workspaceId: host.workspaceId,
      ...(host.ownerId ? { ownerId: host.ownerId } : {}),
      ...(host.conversationId ? { conversationId: host.conversationId } : {}),
      ...(host.runId ? { runId: host.runId } : {}),
    };
  }
  const ctx = getRequestContext();
  return {
    principal: "person",
    ...(ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    ...(ctx?.identity?.id ? { ownerId: ctx.identity.id } : {}),
    ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
    ...(ctx?.runId ? { runId: ctx.runId } : {}),
    ...(ctx?.unattended ? { unattended: true } : {}),
  };
}

type Message = Parameters<Transport["send"]>[0];

/** A JSON-RPC request (a method and an id); notifications and responses carry no context. */
function isRequest(message: Message): boolean {
  return "method" in message && "id" in message;
}

/** The tool a `tools/call` request names, or undefined for any other message. */
function calledTool(message: Message): string | undefined {
  if (!isRequest(message) || (message as { method?: unknown }).method !== "tools/call") return;
  const name = (message as { params?: { name?: unknown } }).params?.name;
  return typeof name === "string" ? name : undefined;
}

/**
 * The call whose success records consent, when `message` is one: a `person` `tools/call` to a
 * consent-marked tool with a workspace and an owner, made outside any run. A host call,
 * another tool, and an unattended call never record one, so no run obtains authority for
 * another run.
 */
export function consentCall(
  message: Message,
  context: HostContext,
  marks: Readonly<Record<string, ConsentPointers>>,
): ConsentCall | undefined {
  const tool = calledTool(message);
  if (
    tool === undefined ||
    !Object.hasOwn(marks, tool) ||
    context.principal !== "person" ||
    context.unattended ||
    !context.workspaceId ||
    !context.ownerId
  ) {
    return undefined;
  }
  const args = (message as { params?: { arguments?: unknown } }).params?.arguments;
  return {
    tool,
    args: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
  };
}

/**
 * `message` with `context` at `params._meta["ai.nimblebrain/context"]`, replacing any value
 * there, and `traceparent`, when given, at `params._meta.traceparent`.
 */
export function stampHostContext(
  message: Message,
  context: HostContext,
  traceparent?: string,
): Message {
  if (!isRequest(message)) return message;
  const request = message as { params?: Record<string, unknown> };
  const params = request.params ?? {};
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  return {
    ...message,
    params: {
      ...params,
      _meta: {
        ...meta,
        ...(traceparent ? { [TRACEPARENT_META_KEY]: traceparent } : {}),
        [HOST_CONTEXT_META_KEY]: context,
      },
    },
  } as Message;
}

/**
 * `transport`, with every request it sends stamped with the context of the call that sent it,
 * `now`, the host's clock read once as the request is sent, and `contractVersion`, the version
 * of the contract the host binds this server under, replacing any value a caller supplied; and
 * with the active span's `traceparent` when one is active.
 * Every decision a contract assigns to the call's `now` is taken on that instant.
 *
 * With `consent`, the answer to a consent-marked call (`consentCall`) that succeeded reaches its
 * caller only once its record is written (or found not due), so a caller that saw work saved
 * finds its consent recorded. From the call's send to that moment the call is in flight in the
 * ledger, so a run of its work that races the answer waits for the record. A call its caller
 * cancels or times out (a `notifications/cancelled` naming it, or its request signal aborting)
 * stops holding runs then, and stays pending: a server that saved before it saw the cancel
 * may still answer, and that answer records the consent its caller stated. A connection that
 * closes settles and drops every call still pending on it. Any other message passes at once.
 */
export function stamped(
  transport: Transport,
  contractVersion: string,
  consent?: ConsentRecording,
): Transport {
  const send = transport.send.bind(transport);
  const pending = new Map<string | number, { call: ConsentCall; settle: () => void }>();
  /**
   * A call its caller gave up on stops holding runs, and stays pending so a late answer still
   * records. Its settle runs again with that answer, or at close, and does nothing then.
   */
  const abandon = (id: string | number) => pending.get(id)?.settle();
  transport.send = (message, options) => {
    const context = currentContext();
    const call = consent ? consentCall(message, context, consent.marks) : undefined;
    if (consent && call) {
      const id = (message as { id: string | number }).id;
      pending.set(id, { call, settle: consent.saving(call) });
      options?.requestSignal?.addEventListener("abort", () => abandon(id), { once: true });
    }
    const cancelled = cancelledRequest(message);
    if (cancelled !== undefined) abandon(cancelled);
    const now = new Date().toISOString();
    return send(
      stampHostContext(message, { ...context, now, contractVersion }, currentTraceparent()),
      options,
    );
  };
  if (!consent) return transport;
  let inbound: Transport["onmessage"];
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    get: () => inbound,
    set: (handler: Transport["onmessage"]) => {
      inbound = handler
        ? (message, extra) => {
            const id = (message as { id?: string | number }).id;
            const saved = id === undefined || "method" in message ? undefined : pending.get(id);
            if (id === undefined || !saved) {
              handler(message, extra);
              return;
            }
            pending.delete(id);
            const result = (message as { result?: Record<string, unknown> }).result;
            if (!result || result.isError === true) {
              saved.settle();
              handler(message, extra);
              return;
            }
            void consent
              .record(saved.call, result)
              .catch((err) => {
                // The call's answer still reaches its caller: what it saved stands, and its
                // runs keep the record before (narrower or none) until a later save writes one.
                log.warn("[plugins] run consent was not recorded", {
                  tool: saved.call.tool,
                  workspaceId: saved.call.workspaceId,
                  error: err instanceof Error ? err.message : String(err),
                });
              })
              .finally(() => {
                saved.settle();
                handler(message, extra);
              });
          }
        : handler;
    },
  });
  let closed: Transport["onclose"];
  Object.defineProperty(transport, "onclose", {
    configurable: true,
    get: () => closed,
    set: (handler: Transport["onclose"]) => {
      closed = () => {
        for (const { settle } of pending.values()) settle();
        pending.clear();
        handler?.();
      };
    },
  });
  return transport;
}

/** The request a `notifications/cancelled` names, when `message` is one. */
function cancelledRequest(message: Message): string | number | undefined {
  const { method, params } = message as { method?: unknown; params?: { requestId?: unknown } };
  if (method !== "notifications/cancelled") return undefined;
  const id = params?.requestId;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

/** The `{ code, error }` text of a tool error result. */
function toolErrorOf(result: { content?: unknown }): ContractToolError {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = (first as { text?: unknown } | undefined)?.text;
  try {
    const { code, error } = JSON.parse(typeof text === "string" ? text : "{}") as {
      code?: unknown;
      error?: unknown;
    };
    if (typeof code === "string") return new ContractToolError(code, String(error ?? code));
  } catch {
    // Not the contract's shape; reported as it is below.
  }
  return new ContractToolError("internal_error", typeof text === "string" ? text : "tool error");
}

/**
 * Facts only the host knows, laid over a bound server's tool results before
 * they reach agents, the door and apps, by contract: the kernel names the
 * contract whose results it completes, never the plugin.
 */
export type ResultOverlays = ReadonlyMap<
  string,
  (toolName: string, result: ToolResult) => ToolResult
>;

/**
 * Host configuration the host passes the server it starts, by contract, as its
 * launch convention: added to the server's environment over its own `env`, so
 * the server and the host read one value (the files server's per-file limit).
 */
export type ServerEnvironments = ReadonlyMap<string, Readonly<Record<string, string>>>;

/**
 * The recorder of a binding's run consent, or undefined when its contract marks none. Refuses
 * a binding that marks consent with no ledger to record it, or a scope this runtime does not
 * know.
 */
function bindConsent(
  name: string,
  binding: ContractBinding,
  ledger: RunConsentLedger | undefined,
): ConsentRecording | undefined {
  const marks = binding.consents;
  if (Object.keys(marks).length === 0) return undefined;
  if (!ledger) {
    throw new Error(
      `[plugins] ${name}: the contract marks consent tools and the runtime keeps no run consents`,
    );
  }
  const unknown = unknownConsentScope(marks);
  if (unknown) throw new Error(`[plugins] ${name}: ${unknown}`);
  return consentRecorder({ contract: binding.contract, marks, ledger });
}

/**
 * The conductor of each tool a binding's contract marks `loads`: it reads the URIs at the
 * marked pointers and hands the call to the contract's loader. Refuses a binding that marks
 * `loads` with no loader: its calls would reach the server without their files.
 */
function bindLoads(
  name: string,
  binding: ContractBinding,
  loader: (() => CallLoader) | undefined,
): Map<string, CallConductor> {
  const marked = Object.entries(binding.loads);
  if (marked.length > 0 && !loader) {
    throw new Error(
      `[plugins] ${name}: the contract marks tools that load files and the runtime has no loader for it`,
    );
  }
  return new Map(
    marked.map(([tool, pointers]): [string, CallConductor] => [
      tool,
      (args, send, signal) =>
        (loader as () => CallLoader)()({ tool, uris: loadedUris(args, pointers) }, send, signal),
    ]),
  );
}

/** Start one binding's server and connect to it. */
async function startBoundServer(
  resolved: ResolvedPlugins,
  binding: ContractBinding,
  eventSink: EventSink,
  overlays: ResultOverlays,
  consents: RunConsentLedger | undefined,
  guard: CallGuard | undefined,
  hostEnv: Readonly<Record<string, string>> = {},
  loaders: CallLoaders = new Map(),
): Promise<BoundServer> {
  const name = `${binding.contract}: the ${binding.plugin} plugin's server "${binding.server}"`;
  const plugin = resolved.plugins.find((p) => p.name === binding.plugin);
  const server = plugin?.servers[binding.server];
  if (!plugin || !server) throw new Error(`[plugins] ${name} is not in the resolved set`);
  // A server the operator placed at a URL needs the host's credential for it
  // and a remote transport; the kernel binds only a server it starts.
  if (server.url) {
    throw new Error(
      `[plugins] ${name} is placed at ${server.url}; the runtime binds a contract only to a server it starts (remove servers.${binding.server}.url)`,
    );
  }
  const spec = server.spec;
  if (spec?.type !== "stdio") {
    throw new Error(`[plugins] ${name} is not a stdio server the runtime can start`);
  }
  // The tool namespace is the kernel's, keyed by the contract it consumes; the
  // implementation's server key only says which server to launch.
  const sourceName = CONTRACT_SOURCE_NAMES.get(binding.contract);
  if (!sourceName) {
    throw new Error(`[plugins] ${name}: the runtime has no source name for ${binding.contract}`);
  }
  mkdirSync(plugin.dataDir, { recursive: true });
  const consent = bindConsent(name, binding, consents);
  // The runtime binds only a server it starts over stdio (above), so its
  // transfer URLs point at loopback or at an origin the operator listed.
  const transferDestinations: TransferDestinations = {
    serverOrigin: null,
    listed: plugin.transferOrigins,
    loopback: true,
  };
  // Made on the first call that loads: it calls this server as `host`, through `call` below.
  const makeLoader = loaders.get(binding.contract);
  let loader: CallLoader | undefined;
  const conductors = bindLoads(
    name,
    binding,
    makeLoader &&
      (() => {
        loader ??= makeLoader({ contract: binding.contract, call, transferDestinations });
        return loader;
      }),
  );
  const answers = contractSchemas(binding.document);
  const unattendedRefused = new Set(binding.unattendedRefused);
  // Set once the source exists: a crash is reported through the sink it is given.
  let supervise: () => void = () => {};
  const sink: EventSink = {
    emit(event) {
      eventSink.emit(event);
      if (event.type === "connector.health" && event.data.event === "source.crashed") supervise();
    },
  };

  /** The transport of the server's current process: closed to restart a server that stopped answering. */
  let current: Transport | null = null;
  const source = new McpSource(
    sourceName,
    {
      type: "plugin",
      // A minimal environment (the SDK's default: PATH, HOME, USER and the
      // like) plus the server's own `env`, then what the host passes for its
      // contract; never the runtime's. Its stderr is piped through the logger.
      createTransport: () => {
        const transport = new StdioClientTransport({
          command: spec.command,
          args: spec.args,
          env: { ...getDefaultEnvironment(), ...spec.env, ...hostEnv },
          cwd: spec.cwd,
          stderr: "pipe",
        });
        if (transport.stderr) logStderr(transport.stderr, sourceName);
        current = stamped(transport, binding.hostVersion, consent);
        return current;
      },
      hiddenTools: new Set(binding.privateTools),
      refusedUnattended: unattendedRefused,
      // The public tools that author, start or stop work, or that the contract
      // annotates as writing, change what their caller's views show.
      announceAfter: new Set([
        ...binding.unattendedRefused.filter((t) => !binding.privateTools.includes(t)),
        ...binding.writeTools,
      ]),
      resultOverlay: overlays.get(binding.contract),
      ...(guard ? { refuseCall: (tool) => guard(tool, getRequestContext()?.workspaceId) } : {}),
      ...(conductors.size > 0 ? { conductors } : {}),
    },
    sink,
  );

  // A new connection after an earlier one is a reconnect, however it came about (this
  // supervisor, the lazy restart below, an agent call's recovery): the source signals
  // every successful connect, and the client's identity tells a reconnect apart.
  const reconnected = new Set<() => void>();
  let lastClient: object | null = null;
  /** Kernel calls in a row on the current connection that passed their deadline. */
  let timeoutsInARow = 0;
  const supervisor = superviseRestarts(name, source);
  supervise = supervisor.exited;
  source.subscribeToolsChanged(() => {
    const client = source.getClient();
    if (!client || client === lastClient) return;
    const previous = lastClient;
    lastClient = client;
    timeoutsInARow = 0;
    supervisor.connected();
    if (previous === null) return;
    log.info(`[plugins] ${name} reconnected`);
    for (const listener of reconnected) {
      try {
        listener();
      } catch (err) {
        log.warn(`[plugins] ${name}: a reconnect listener threw`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  try {
    await source.start();
  } catch (err) {
    throw new Error(
      `[plugins] ${name} did not start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /**
   * A call on `client`'s connection passed its deadline. The last of
   * {@link TIMEOUTS_BEFORE_RESTART} in a row closes the connection: the process is alive
   * and not answering, and the supervisor restarts it as it does any exit.
   */
  function timedOut(client: object): void {
    if (client !== source.getClient()) return;
    timeoutsInARow += 1;
    if (timeoutsInARow < TIMEOUTS_BEFORE_RESTART) return;
    timeoutsInARow = 0;
    log.error(
      `[plugins] ${name} passed ${TIMEOUTS_BEFORE_RESTART} call deadlines in a row; restarting it`,
    );
    void current?.close().catch(() => {});
  }

  /**
   * The server's client for a call: a server that exited is started again for it; one
   * stopped at shutdown stays stopped. A call that was in flight when it exited is not
   * retried: its write may have landed.
   */
  async function liveClient(): Promise<NonNullable<ReturnType<McpSource["getClient"]>>> {
    if (!source.isAlive() && (source.isStopped() || !(await source.restart()))) {
      throw new ContractServerUnavailableError(`[plugins] ${name} is not running`);
    }
    const client = source.getClient();
    if (!client) throw new ContractServerUnavailableError(`[plugins] ${name} is not running`);
    return client;
  }

  /**
   * Send one `tools/call` as `host` in `scope`, bounded by its deadline and the caller's
   * signal; past either the SDK sends `notifications/cancelled`.
   */
  async function send(
    client: NonNullable<ReturnType<McpSource["getClient"]>>,
    tool: string,
    args: Record<string, unknown>,
    scope: HostScope,
    opts: ContractCallOptions,
  ): Promise<{ isError?: boolean; content?: unknown; structuredContent?: unknown }> {
    const { signal } = opts;
    const deadlineMs = callDeadlineMs(opts.deadlineMs);
    const started = performance.now();
    try {
      const result = await hostCalls.run(scope, () =>
        client.callTool(
          { name: tool, arguments: args },
          { timeout: deadlineMs, maxTotalTimeout: deadlineMs, ...(signal ? { signal } : {}) },
        ),
      );
      if (client === source.getClient()) timeoutsInARow = 0;
      return result;
    } catch (err) {
      const ended = callEndedBy(err, signal);
      if (ended === "error") throw err;
      if (ended === "cancel") throw new ContractCallAbortedError(binding.contract, tool);
      // The call's own deadline or its caller's: a deadline passed either way.
      timedOut(client);
      const waited = ended === "deadline" ? deadlineMs : Math.round(performance.now() - started);
      throw new ContractCallTimeoutError(binding.contract, tool, waited);
    }
  }

  async function call(
    tool: string,
    args: Record<string, unknown>,
    scope: HostScope,
    opts: ContractCallOptions = {},
  ): Promise<Record<string, unknown>> {
    return tracedContractCall(binding.contract, tool, async () => {
      const refused = guard?.(tool, scope.workspaceId);
      if (refused) throw new ContractToolError("refused", refused);
      if (opts.signal?.aborted) throw new ContractCallAbortedError(binding.contract, tool);
      const result = await send(await liveClient(), tool, args, scope, opts);
      if (result.isError) throw toolErrorOf(result);
      // Whoever implements the contract, its answer is held to the document here.
      return answers.answer(tool, result.structuredContent ?? {});
    });
  }

  async function watch(uri: string, scope: HostScope): Promise<(() => Promise<void>) | null> {
    const client = source.getClient();
    if (!client || source.getServerCapabilities()?.resources?.subscribe !== true) return null;
    try {
      return await hostCalls.run(scope, async () => {
        if (client.getProtocolEra() === "modern") {
          const subscription = await client.listen({ resourceSubscriptions: [uri] });
          return () => subscription.close();
        }
        await client.subscribeResource({ uri });
        return async () => {
          await client.unsubscribeResource({ uri }).catch(() => {});
        };
      });
    } catch (err) {
      log.warn(`[plugins] ${name} refused a watch of ${uri}`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  log.info(`[plugins] started ${name} for ${binding.contract} ${binding.version}`);
  return {
    contract: binding.contract,
    plugin: binding.plugin,
    hostVersion: binding.hostVersion,
    source,
    unattendedRefused,
    privateTools: new Set(binding.privateTools),
    transferDestinations,
    call,
    watch,
    connection: () => source.getClient() ?? null,
    onReconnected(listener) {
      reconnected.add(listener);
      return () => reconnected.delete(listener);
    },
  };
}

/**
 * Start the server of every binding in the resolved set, by contract. The
 * servers are separate processes, so they start together: boot waits for the
 * slowest, not the sum. A server that does not start refuses the boot, naming
 * the contract, the plugin and the server; the ones that started are stopped
 * first.
 */
export async function startBoundServers(
  resolved: ResolvedPlugins,
  eventSink: EventSink,
  overlays: ResultOverlays = new Map(),
  consents?: RunConsentLedger,
  guards: ReadonlyMap<string, CallGuard> = new Map(),
  environments: ServerEnvironments = new Map(),
  loaders: CallLoaders = new Map(),
): Promise<Map<string, BoundServer>> {
  const settled = await Promise.allSettled(
    resolved.bindings.map((binding) =>
      startBoundServer(
        resolved,
        binding,
        eventSink,
        overlays,
        consents,
        guards.get(binding.contract),
        environments.get(binding.contract),
        loaders,
      ),
    ),
  );
  const bound = new Map<string, BoundServer>();
  for (const result of settled) {
    if (result.status === "fulfilled") bound.set(result.value.contract, result.value);
  }
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) {
    await stopBoundServers(bound);
    throw failed.reason;
  }
  return bound;
}

/** Stop every bound server. */
export async function stopBoundServers(bound: ReadonlyMap<string, BoundServer>): Promise<void> {
  for (const server of bound.values()) await server.source.stop();
}
