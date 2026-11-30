/**
 * The servers the kernel binds to the contracts it consumes (ADR-0076): each
 * started from its plugin's `mcp.json`, held as one MCP connection, and
 * reached two ways.
 *
 * - **The kernel's own contract client** (`BoundServer.call`) presents
 *   `host`. It alone can: the scope it runs calls under lives in this module
 *   and nothing exports it.
 * - **Everything else** reaches the server through its tool source
 *   (`BoundServer.source`): agents through the ToolRouter, MCP clients at the
 *   door, MCP Apps through the bridge. Each request presents `person`, with
 *   the workspace, owner and conversation the runtime verified for it. The
 *   source never lists the contract's private tools and refuses to call them.
 *
 * Every request to the server passes through one transport `send`, which sets
 * `params._meta["ai.nimblebrain/context"]` after every other `_meta` merge and
 * overwrites whatever a caller put there (`contracts/host-context/CONTEXT.md`).
 * Every request carries `now`, the host's clock as it is sent. A `person` call
 * made inside an unattended run carries `unattended: true` (§7).
 *
 * The same transport issues run grants (§6): the answer to a successful `person`
 * call to a tool the contract document marks with a `grant`, with a workspace
 * and an owner, outside any run, and whose arguments state the tools, is held
 * until the host has read what the grant binds at the marking's pointers,
 * signed it under the marking's scope, and stored it with the contract's private
 * `store_grant`. Nothing here names a contract: the scope, the pointers and the
 * tools come from the document.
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
import { log } from "../observability/log.ts";
import { getRequestContext } from "../runtime/request-context.ts";
import { KNOWN_GRANT_SCOPES, type RunGrantClaims, sameToolSet } from "../runtime/run-grant.ts";
import { CONTRACT_SOURCE_NAMES } from "../tools/identity-sources.ts";
import { McpSource } from "../tools/mcp-source.ts";
import type { ContractBinding, GrantPointers } from "./contracts.ts";
import type { ResolvedPlugins } from "./index.ts";

/** Where a request carries its host context. */
export const HOST_CONTEXT_META_KEY = "ai.nimblebrain/context";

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

/** Signs the run grant a grant-marked call's success issues. */
export type GrantSigner = (claims: RunGrantClaims) => string;

/** A successful person call to a grant-marked tool, as the host issues its grant. */
export interface GrantedCall {
  tool: string;
  args: Record<string, unknown>;
  workspaceId: string;
  ownerId: string;
}

/** What the transport needs to issue grants: each grant-marked tool's pointers, and the issuer. */
export interface GrantIssuing {
  marks: Readonly<Record<string, GrantPointers>>;
  /** Issue and store the grant for a call's successful result; resolves when that is done or refused. */
  issue(call: GrantedCall, result: Record<string, unknown>): Promise<void>;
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

/** A non-empty array of non-empty strings: a tool list a grant can sign. */
const isToolList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.every(isText);

/**
 * The claims a successful result of `call` binds, or null when it gets no grant
 * (host-context §6): the arguments state the tools (a non-empty array of strings at
 * `statedTools`), and the result holds a non-empty string at `subject`, a non-negative integer
 * at `revision`, and, at `tools`, an array equal to the stated one as a set. A call that states no tools changed nothing a grant
 * binds, so the grant stored before still covers its subject; a result whose tools differ
 * from the stated ones would widen or narrow what the person said, so it gets none. The
 * claims carry the marking's scope.
 */
export function grantClaims(
  contract: string,
  pointers: GrantPointers,
  call: GrantedCall,
  structured: unknown,
): RunGrantClaims | null {
  const stated = pointerValue(call.args, pointers.statedTools);
  if (!isToolList(stated)) return null;
  const subject = pointerValue(structured, pointers.subject);
  const revision = pointerValue(structured, pointers.revision);
  const tools = pointerValue(structured, pointers.tools);
  if (!isText(subject) || !isToolList(tools) || !sameToolSet(stated, tools)) return null;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return null;
  return {
    contract,
    workspaceId: call.workspaceId,
    ownerId: call.ownerId,
    grantScope: pointers.scope,
    subject,
    revision,
    tools,
  };
}

/** The private tool a contract that marks grants serves, which the host stores each grant with. */
export const STORE_GRANT_TOOL = "store_grant";

/** Why a contract's grant markings cannot bind here (a scope this host does not know), or null. */
export function unknownGrantScope(marks: Readonly<Record<string, GrantPointers>>): string | null {
  for (const [tool, pointers] of Object.entries(marks)) {
    if (!KNOWN_GRANT_SCOPES.has(pointers.scope)) {
      return `${tool}'s grant marking names scope "${pointers.scope}", which this runtime does not know`;
    }
  }
  return null;
}

/**
 * The issuer of a binding's run grants (host-context §6): after a successful person call to
 * a grant-marked tool that stated its tools, sign what its result binds and store it, as
 * host, in the call's workspace and owner. Issuance is serialized per (contract, workspace,
 * owner, subject), so grants for one subject are stored in the order their calls answered
 * and the last stored is the latest call's. A store that reached no answer (the server
 * restarted between the call and its grant) is sent once more, since `store_grant` is
 * idempotent; a refusal the server answered (the task was deleted, or a later save made the
 * grant stale) is final. A
 * second failure rejects, for the caller to log.
 */
export function grantIssuer(opts: {
  contract: string;
  marks: Readonly<Record<string, GrantPointers>>;
  sign: GrantSigner;
  store: (
    grant: { subject: string; revision: number; grant: string },
    scope: { workspaceId: string; ownerId: string },
  ) => Promise<unknown>;
}): GrantIssuing {
  const { contract, marks, sign, store } = opts;
  const issuing = new Map<string, Promise<void>>();
  const storeOnce = async (
    stored: { subject: string; revision: number; grant: string },
    granted: GrantedCall,
  ) => {
    const scope = { workspaceId: granted.workspaceId, ownerId: granted.ownerId };
    await store(stored, scope).catch((err) => {
      if (err instanceof ContractToolError) throw err;
      return store(stored, scope);
    });
  };
  return {
    marks,
    issue(granted, result) {
      const pointers = marks[granted.tool];
      const claims = pointers
        ? grantClaims(contract, pointers, granted, result.structuredContent)
        : null;
      // No tools stated, no subject in the result, or tools other than those stated.
      if (!claims) return Promise.resolve();
      const key = JSON.stringify([contract, claims.workspaceId, claims.ownerId, claims.subject]);
      const grant = sign(claims);
      const mine = (issuing.get(key) ?? Promise.resolve()).then(() =>
        storeOnce({ subject: claims.subject, revision: claims.revision, grant }, granted),
      );
      const settled = mine.catch(() => {});
      issuing.set(key, settled);
      void settled.then(() => {
        if (issuing.get(key) === settled) issuing.delete(key);
      });
      return mine;
    },
  };
}

/** A contract tool's `{ code, error }` failure, as the server answered it. */
export class ContractToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ContractToolError";
  }
}

/** A server bound to a contract, started and connected. */
export interface BoundServer {
  contract: string;
  plugin: string;
  /** The version of the contract this kernel consumes: the `version` a private call sends. */
  hostVersion: string;
  /** The tool source agents, the door and the bridge reach the server through; it presents `person`. */
  source: McpSource;
  /** The contract's tools no call made inside an unattended run reaches, by bare name. */
  unattendedRefused: ReadonlySet<string>;
  /** The contract's private tools, which only the kernel calls, by bare name. */
  privateTools: ReadonlySet<string>;
  /** Where the binding's transfer URLs may point. */
  transferDestinations: TransferDestinations;
  /** The kernel's own call: presents `host` in `scope`. Throws {@link ContractToolError} on a tool error. */
  call(
    tool: string,
    args: Record<string, unknown>,
    scope: HostScope,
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
 * The call whose success issues a grant, when `message` is one: a `person` `tools/call` to a
 * grant-marked tool with a workspace and an owner, made outside any run. A host call,
 * another tool, and an unattended call never issue one, so no run obtains authority for
 * another run.
 */
export function grantableCall(
  message: Message,
  context: HostContext,
  marks: Readonly<Record<string, GrantPointers>>,
): GrantedCall | undefined {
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

/** `message` with `context` at `params._meta["ai.nimblebrain/context"]`, replacing any value there. */
export function stampHostContext(message: Message, context: HostContext): Message {
  if (!isRequest(message)) return message;
  const request = message as { params?: Record<string, unknown> };
  const params = request.params ?? {};
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  return {
    ...message,
    params: { ...params, _meta: { ...meta, [HOST_CONTEXT_META_KEY]: context } },
  } as Message;
}

/**
 * `transport`, with every request it sends stamped with the context of the call that sent it
 * and `now`, the host's clock read once as the request is sent, replacing any value a caller
 * supplied. Every decision a contract assigns to the call's `now` is taken on that instant.
 *
 * With `grants`, the answer to a grantable call (`grantableCall`) that succeeded reaches its
 * caller only once `grants.issue` has stored the grant or refused it, so a caller that saw a
 * definition saved finds its grant stored. Any other message passes at once.
 */
export function stamped(transport: Transport, grants?: GrantIssuing): Transport {
  const send = transport.send.bind(transport);
  const pending = new Map<string | number, GrantedCall>();
  transport.send = (message, options) => {
    const context = currentContext();
    const granted = grants ? grantableCall(message, context, grants.marks) : undefined;
    if (granted) pending.set((message as { id: string | number }).id, granted);
    return send(stampHostContext(message, { ...context, now: new Date().toISOString() }), options);
  };
  if (!grants) return transport;
  let inbound: Transport["onmessage"];
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    get: () => inbound,
    set: (handler: Transport["onmessage"]) => {
      inbound = handler
        ? (message, extra) => {
            const id = (message as { id?: string | number }).id;
            const granted = id === undefined || "method" in message ? undefined : pending.get(id);
            if (id !== undefined && granted) pending.delete(id);
            const result = (message as { result?: Record<string, unknown> }).result;
            if (!granted || !result || result.isError === true) {
              handler(message, extra);
              return;
            }
            void grants
              .issue(granted, result)
              .catch((err) => {
                // The call's answer still reaches its caller: what it saved stands, and waits
                // to run until a later save that states its tools stores a grant.
                log.warn("[plugins] a run grant was not stored after one retry", {
                  tool: granted.tool,
                  workspaceId: granted.workspaceId,
                  error: err instanceof Error ? err.message : String(err),
                });
              })
              .finally(() => handler(message, extra));
          }
        : handler;
    },
  });
  return transport;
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
 * The issuer of a binding's run grants, or undefined when its contract marks none. Refuses a
 * binding that marks grants with no grant key to sign them, no private `store_grant` to store
 * them, or a scope this runtime does not know.
 */
function bindGrants(
  name: string,
  binding: ContractBinding,
  signGrant: GrantSigner | undefined,
  store: (
    grant: { subject: string; revision: number; grant: string },
    scope: { workspaceId: string; ownerId: string },
  ) => Promise<unknown>,
): GrantIssuing | undefined {
  const marks = binding.grants;
  if (Object.keys(marks).length === 0) return undefined;
  if (!signGrant) {
    throw new Error(
      `[plugins] ${name}: the contract marks grant tools and the runtime holds no grant key`,
    );
  }
  if (!binding.privateTools.includes(STORE_GRANT_TOOL)) {
    throw new Error(
      `[plugins] ${name}: the contract marks grant tools and has no private store_grant`,
    );
  }
  const unknown = unknownGrantScope(marks);
  if (unknown) throw new Error(`[plugins] ${name}: ${unknown}`);
  return grantIssuer({ contract: binding.contract, marks, sign: signGrant, store });
}

/** Start one binding's server and connect to it. */
async function startBoundServer(
  resolved: ResolvedPlugins,
  binding: ContractBinding,
  eventSink: EventSink,
  overlays: ResultOverlays,
  signGrant: GrantSigner | undefined,
  guard: CallGuard | undefined,
  hostEnv: Readonly<Record<string, string>> = {},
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
  const grants = bindGrants(name, binding, signGrant, (stored, scope) =>
    call(STORE_GRANT_TOOL, { version: binding.hostVersion, ...stored }, scope),
  );
  const unattendedRefused = new Set(binding.unattendedRefused);
  // Set once the source exists: a crash is reported through the sink it is given.
  let supervise: () => void = () => {};
  const sink: EventSink = {
    emit(event) {
      eventSink.emit(event);
      if (event.type === "connector.health" && event.data.event === "source.crashed") supervise();
    },
  };

  const source = new McpSource(
    sourceName,
    {
      type: "plugin",
      // A minimal environment (the SDK's default: PATH, HOME, USER and the
      // like) plus the server's own `env`, then what the host passes for its
      // contract; never the runtime's.
      createTransport: () =>
        stamped(
          new StdioClientTransport({
            command: spec.command,
            args: spec.args,
            env: { ...getDefaultEnvironment(), ...spec.env, ...hostEnv },
            cwd: spec.cwd,
            stderr: "inherit",
          }),
          grants,
        ),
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
    },
    sink,
  );

  // A new connection after an earlier one is a reconnect, however it came about (this
  // supervisor, the lazy restart below, an agent call's recovery): the source signals
  // every successful connect, and the client's identity tells a reconnect apart.
  const reconnected = new Set<() => void>();
  let lastClient: object | null = null;
  const supervisor = superviseRestarts(name, source);
  supervise = supervisor.exited;
  source.subscribeToolsChanged(() => {
    const client = source.getClient();
    if (!client || client === lastClient) return;
    const previous = lastClient;
    lastClient = client;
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

  async function call(
    tool: string,
    args: Record<string, unknown>,
    scope: HostScope,
  ): Promise<Record<string, unknown>> {
    const refused = guard?.(tool, scope.workspaceId);
    if (refused) throw new ContractToolError("refused", refused);
    // A server that exited is started again for the next call; one stopped at
    // shutdown stays stopped. A call that was in flight when it exited is not
    // retried: its write may have landed.
    if (!source.isAlive() && (source.isStopped() || !(await source.restart()))) {
      throw new Error(`[plugins] ${name} is not running`);
    }
    const client = source.getClient();
    if (!client) throw new Error(`[plugins] ${name} is not running`);
    const result = (await hostCalls.run(scope, () =>
      client.callTool({ name: tool, arguments: args }),
    )) as { isError?: boolean; content?: unknown; structuredContent?: unknown };
    if (result.isError) throw toolErrorOf(result);
    return (result.structuredContent ?? {}) as Record<string, unknown>;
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
    // The runtime binds only a server it starts over stdio (above), so its
    // transfer URLs point at loopback or at an origin the operator listed.
    transferDestinations: { serverOrigin: null, listed: plugin.transferOrigins, loopback: true },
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
  signGrant?: GrantSigner,
  guards: ReadonlyMap<string, CallGuard> = new Map(),
  environments: ServerEnvironments = new Map(),
): Promise<Map<string, BoundServer>> {
  const settled = await Promise.allSettled(
    resolved.bindings.map((binding) =>
      startBoundServer(
        resolved,
        binding,
        eventSink,
        overlays,
        signGrant,
        guards.get(binding.contract),
        environments.get(binding.contract),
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
