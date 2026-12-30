/**
 * MCP Server endpoint — exposes the platform as an MCP server via Streamable HTTP.
 *
 * `/mcp/<wsId>` speaks the 2026-07-28 revision, and nothing earlier. Each
 * request is served on its own by an SDK v2 server (`createMcpHandler`) under
 * the request's `_meta` envelope: there is no `initialize`, no session, and no
 * per-process state, so any process can answer any request. A request without
 * the envelope (2025-era traffic) gets the SDK's `-32022` naming the supported
 * version.
 *
 * External MCP clients (Claude Code, Claude, etc.) connect to `/mcp/<wsId>` and
 * reach that workspace's tools through the standard MCP protocol.
 *
 * **A request is bound to (identity, workspace).** The workspace is the one in
 * the URL, membership-validated by the route (`routes/mcp.ts`) on every
 * request before it reaches this host. `tools/list` returns that workspace's
 * tools + the caller's identity tools, all bare; `tools/call` is walled to it —
 * a `ws_<other>-…` name cannot address another workspace at all, because that
 * form is retired and refused as `invalid_tool_name`.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CallToolRequest,
  CallToolResult,
  ClientCapabilities,
  CompleteRequest,
  CompleteResult,
  GetPromptRequest,
  GetPromptResult,
  InputRequiredResult,
  ListResourcesRequest,
  ListResourcesResult,
  ListResourceTemplatesRequest,
  ListResourceTemplatesResult,
  ListToolsResult,
  Prompt,
  ReadResourceRequest,
  ReadResourceResult,
  Resource,
  Tool,
} from "@modelcontextprotocol/server";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  createRequestStateCodec,
  isInputRequiredResult,
  isLegacyRequest,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  readRequestBody,
  Server,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { isToolEnabled, isToolVisibleToRole, type ResolvedFeatures } from "../config/features.ts";
import type { CatalogOwner } from "../connectors/catalog/binding.ts";
import { humanSize } from "../files/human-size.ts";
import { FILE_URI_SCHEME, FILE_URI_TEMPLATE } from "../files/uri.ts";
import type { TokenGrant, UserIdentity } from "../identity/provider.ts";
import { log } from "../observability/log.ts";
import {
  ConnectorGrantDenied,
  resolveGrantedPersonalConnector,
  routeToolCall,
  UnknownIdentitySource,
  UnknownNamespacedToolName,
  UnknownToolSource,
  WorkspaceAccessDenied,
} from "../orchestrator/index.ts";
import { assertToolAllowed } from "../permissions/assert-tool-allowed.ts";
import { wrapContained } from "../prompt/containment.ts";
import { isAgentCallable, isAppCallable, isModelVisible, type ToolResult } from "../run/types.ts";
import {
  type RequestContext,
  runForNoOne,
  runWithRequestContext,
} from "../runtime/request-context.ts";
import type { Runtime } from "../runtime/runtime.ts";
import {
  parseSkillEntry,
  SKILLS_EXTENSION_ID,
  type SkillEntry,
} from "../skills/skills-extension.ts";
import { isHostDocumentSource } from "../tools/host-document-sources.ts";
import { IDENTITY_SOURCES, isPersonalConnectorName } from "../tools/identity-sources.ts";
import { McpSource } from "../tools/mcp-source.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { McpCaller, TaskOwnerContext, ToolSource } from "../tools/types.ts";
import { recordToolUsage } from "../usage/record.ts";
import { readUsageReport } from "../usage/tool-report.ts";
import type { ToolUsageItem } from "../usage/types.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import { toWireJson } from "../util/wire-json.ts";
import { listFileResources, readFileResource } from "./file-doors.ts";
import { buildResourceEnvelopeEntry } from "./handlers.ts";
import { argsDigest, relayInputRequests } from "./mcp-input-relay.ts";
import {
  answerModernTaskRequest,
  type ModernCreateTaskResult,
  type ModernTaskContext,
  modernCreateTaskResult,
  optsInToTasks,
  TASKS_EXTENSION_ID,
  type TaskAwareSource,
  type TaskScope,
  type TaskUsage,
} from "./mcp-modern-tasks.ts";
import { apiError } from "./types.ts";

/**
 * The most bytes one `/mcp` request body may hold: room for the files
 * contract's `create`, whose body is at most 4 MiB decoded (5.6 MiB as
 * base64), with its JSON-RPC envelope. The route's `bodyLimit` refuses a
 * larger declared `Content-Length`; `handle` counts the bytes that actually
 * arrive, so a chunked body meets the same bound. The SDK reads the rebuilt
 * body again under {@link SDK_REQUEST_BODY_BYTES}, three times this, since
 * each invalid UTF-8 byte becomes a three-byte U+FFFD.
 */
export const MAX_MCP_REQUEST_BODY_BYTES = 8 * 1_048_576;

/** What the SDK may read of the rebuilt body: three bytes for each one {@link MAX_MCP_REQUEST_BODY_BYTES} admits. */
const SDK_REQUEST_BODY_BYTES = 3 * MAX_MCP_REQUEST_BODY_BYTES;

/**
 * JSON-RPC error code for a `resources/read` whose URI resolves nowhere:
 * `-32602` (Invalid Params), as the 2026-07-28 revision requires.
 */
const RESOURCE_NOT_FOUND_CODE = ProtocolErrorCode.InvalidParams;

/**
 * A JSON-RPC error a handler throws. The message carries the `MCP error <code>:`
 * prefix every `/mcp` error has always carried, so a client matching on the
 * text reads the same thing.
 */
function mcpError(code: number, message: string, data?: unknown): ProtocolError {
  return new ProtocolError(code, `MCP error ${code}: ${message}`, data);
}

const mcpPkgPath = resolve(import.meta.dirname ?? __dirname, "../../package.json");
const mcpPkg = JSON.parse(readFileSync(mcpPkgPath, "utf-8")) as {
  version: string;
};
// Prefer the build-time-injected git tag; fall back to package.json for local dev.
const MCP_SERVER_VERSION = process.env.NB_VERSION || mcpPkg.version;

/** Cap on distinct User-Agents `logRefusedClient` remembers. */
const MAX_SEEN_REFUSED_CLIENTS = 256;

/**
 * The (identity, workspace, grant) a request addresses. `workspaceId` is the
 * membership-validated workspace from the URL.
 */
export interface McpRequestContext {
  identity: UserIdentity | null;
  workspaceId: string;
  /**
   * The kind of grant the caller's credential carries. Only a `first_party`
   * caller's `tools/call` can be an app's (`isAppCall`): a `resource` token was
   * minted for an external MCP client, whose calls are an agent's whatever
   * `_meta` they carry.
   */
  grant: TokenGrant["kind"];
}

/**
 * The `/mcp/<wsId>` door. It holds no per-request or per-client state: every
 * request is served by a server built for it, bound to the request's own
 * (identity, workspace, grant). Constructed in `startServer`, threaded through
 * `AppContext`, used by `routes/mcp.ts`.
 */
/** How many finished tasks' usage the door remembers recording. */
const MAX_USAGE_RECORDED_TASKS = 10_000;

export class McpServerHost {
  /** User-Agents already logged by `logRefusedClient`. */
  private readonly seenRefusedClients = new Set<string>();
  private readonly runtime: Runtime | null;
  /**
   * Seals each `requestState` the door hands a client ({@link CallerRound}).
   * Per process: a restart ends the input rounds in flight, whose retries then
   * get `-32602` and start the call again.
   */
  private readonly roundKey = randomBytes(32);
  /**
   * Tasks whose usage report is recorded already, so a terminal outcome polled
   * any number of times is recorded once (ADR-0084). In process and bounded:
   * the runtime runs one replica (see `src/api/AGENTS.md`, "Running more than
   * one replica"), and the oldest ids leave first, long after their task's
   * outcome has been read.
   */
  private readonly usageRecordedTasks = new Set<string>();

  /**
   * `runtime` serves `tools/list` (the caller's identity tools, via
   * `listIdentitySourceTools`) and `tools/call` (via the orchestrator's
   * `routeToolCall`). Without one, `tools/list` returns an empty list and
   * `tools/call` rejects with `-32601 method not supported`.
   */
  constructor(runtime?: Runtime) {
    this.runtime = runtime ?? null;
  }

  /**
   * Record a finished task's usage report once, attributed to the polling
   * request's identity and workspace: the task's owner check makes them the
   * ones that started it. No second `bridge.tool.done` goes out, since the
   * task's acceptance was recorded as the call.
   */
  private recordTaskUsage(requestCtx: McpRequestContext, usage: TaskUsage): void {
    const key = JSON.stringify([requestCtx.workspaceId, usage.source, usage.taskId]);
    if (this.usageRecordedTasks.has(key)) return;
    this.usageRecordedTasks.add(key);
    if (this.usageRecordedTasks.size > MAX_USAGE_RECORDED_TASKS) {
      const oldest = this.usageRecordedTasks.values().next().value;
      if (oldest !== undefined) this.usageRecordedTasks.delete(oldest);
    }
    const clientName = usage.scoped ? undefined : clientNameOf(usage.meta);
    const lifecycle = this.runtime?.getLifecycle();
    recordToolUsage(
      `${usage.source}__${usage.toolName ?? "unknown"}`,
      usage.items,
      {
        userId: requestCtx.identity?.id ?? null,
        workspaceId: requestCtx.workspaceId,
        ...(clientName ? { clientName } : {}),
      },
      lifecycle
        ? (owner, serverName) => lifecycle.connectorCatalogId(owner, serverName)
        : undefined,
    );
  }

  /**
   * Serve one request. The SDK answers every method and shape: a POST under the
   * 2026-07-28 envelope is served, a request without it gets `-32022` naming the
   * supported version, and GET or DELETE (no session, no standalone stream)
   * gets `405`.
   *
   * `tasks/get` and `tasks/cancel` are answered ahead of the SDK, which routes
   * no task method (`mcp-modern-tasks.ts`), but only under the envelope: a
   * 2025-era task request gets the SDK's refusal like any other.
   */
  async handle(
    request: Request,
    features: ResolvedFeatures,
    requestCtx: McpRequestContext,
  ): Promise<Response> {
    const bounded = await this.boundedRequest(request);
    if (bounded instanceof Response) return bounded;
    request = bounded;
    if (request.method === "POST" && (await isLegacyRequest(request))) {
      this.logRefusedClient(request);
    } else {
      const taskReply = await answerModernTaskRequest(
        request,
        modernTaskContext(this.runtime, requestCtx, (usage) =>
          this.recordTaskUsage(requestCtx, usage),
        ),
        (meta) => taskScope(meta, requestCtx.workspaceId),
      );
      if (taskReply) return taskReply;
    }
    const handler = createMcpHandler(
      async () =>
        createServer(
          this.runtime,
          features,
          requestCtx,
          this.roundKey,
          await doorInstructions(this.runtime, requestCtx.workspaceId),
        ),
      {
        legacy: "reject",
        maxRequestBodySize: SDK_REQUEST_BODY_BYTES,
        onerror: (err) => log.warn(`[mcp] request failed: ${err.message}`),
      },
    );
    return handler.fetch(request);
  }

  /**
   * Read the body once, up to `MAX_MCP_REQUEST_BODY_BYTES`, before anything
   * parses it, and hand back a request holding what was read. The task answer
   * above parses the body ahead of the SDK and has no bound of its own, and the
   * route's `bodyLimit` judges only a declared length, so without this a chunked
   * body is buffered whole. What is handed on is already within the bound, so
   * the SDK's own limit never decides. A body over the bound is cancelled, not
   * read to its end, and the connection still serves the next request. Its
   * refusals use `apiError`, as the route's `bodyLimit` does, so a body is
   * refused the same way whether its length was declared or counted.
   */
  private async boundedRequest(request: Request): Promise<Request | Response> {
    if (!request.body) return request;
    const body = await readRequestBody(request, MAX_MCP_REQUEST_BODY_BYTES).catch(() => null);
    if (!body) return apiError(400, "bad_request", "Could not read the request body.");
    if (body.tooLarge) {
      void request.body.cancel().catch(() => {});
      return apiError(
        413,
        "payload_too_large",
        `Request body is over the limit of ${humanSize(MAX_MCP_REQUEST_BODY_BYTES)}.`,
        { limit: MAX_MCP_REQUEST_BODY_BYTES },
      );
    }
    return new Request(request, { body: body.text });
  }

  /**
   * Log each kind of client refused for speaking a revision before 2026-07-28,
   * once per User-Agent per process, so a client that needs upgrading shows in
   * the logs. Bounded: past the cap, new User-Agents go unlogged.
   */
  private logRefusedClient(request: Request): void {
    const userAgent = (request.headers.get("user-agent") ?? "none").slice(0, 200);
    if (
      this.seenRefusedClients.has(userAgent) ||
      this.seenRefusedClients.size >= MAX_SEEN_REFUSED_CLIENTS
    ) {
      return;
    }
    this.seenRefusedClients.add(userAgent);
    log.info(`[mcp] refused a pre-2026-07-28 client userAgent=${JSON.stringify(userAgent)}`);
  }
}

/**
 * The requests `/mcp` answers, bound to one (identity, workspace).
 *
 * The request is walled to its one workspace (`requestCtx.workspaceId`, from
 * the URL). `tools/list` serves that workspace's tools (bare) plus the caller's
 * identity tools (conversations / files / tasks). Every `tools/call`
 * routes through `routeToolCall`, and no name can address another workspace:
 * the `ws_<id>-` form is retired and refused as `invalid_tool_name`.
 *
 * A call runs as a task when the request opts in to the tasks extension
 * ({@link TaskAsk}), and the door holds no task table: a task it starts is
 * found again through the id it hands out (`mcp-modern-tasks.ts`).
 *
 * When `runtime` is null (unit tests), tool handlers degrade to safe no-ops:
 * `tools/list` returns empty and `tools/call` rejects with `-32601 Method not
 * found`.
 */
interface McpHandlers {
  listTools(): Promise<ListToolsResult>;
  callTool(request: CallToolRequest, ask: TaskAsk): Promise<ToolCallAnswer>;
  listResources(request: ListResourcesRequest): Promise<ListResourcesResult>;
  listResourceTemplates(
    request: ListResourceTemplatesRequest,
  ): Promise<ListResourceTemplatesResult>;
  readResource(request: ReadResourceRequest): Promise<ReadResourceResult>;
}

function createHandlers(
  runtime: Runtime | null,
  features: ResolvedFeatures,
  requestCtx: McpRequestContext,
): McpHandlers {
  const identityId = requestCtx.identity?.id ?? null;
  const wsId = requestCtx.workspaceId;

  const listTools = async (): Promise<ListToolsResult> => {
    if (!runtime || !identityId) {
      // Unauthenticated / no-runtime path: empty list, not an error — the SDK
      // requires a response.
      return { tools: [] };
    }
    // Walled to the request's workspace: that workspace's tools + the caller's
    // identity tools, all bare. A retired `ws_<id>-` name is refused at
    // `tools/call` as `invalid_tool_name`.
    const all = await runtime.listToolsForWorkspace(wsId, identityId);
    const orgRole = requestCtx.identity?.orgRole;
    return {
      tools: all
        // A tool without "model" in its `ui.visibility` is left out of an
        // agent's tool list (MCP Apps), this surface included (mirrors
        // `callToolSurface` on the chat path). An agent's `tools/call` that names
        // one is refused too (`assertAgentMayCall`); only an app's call reaches it.
        .filter(isModelVisible)
        .filter((t) => isToolEnabled(t.name, features))
        .filter((t) => isToolVisibleToRole(t.name, orgRole))
        // Both spec metadata namespaces go out under their own names: `_meta`
        // for host conventions, `annotations` for the spec's behavioural hints.
        // A client that reads `destructiveHint` before spending the call can
        // only do so if we forward what the upstream tool declared.
        .map((t) => ({
          name: t.name,
          description: t.description,
          // The SDK's own schema types, not a restated copy: the value was
          // validated at the source's listing, and a hand-written shape goes
          // stale the next time the spec tightens what a JSON Schema may hold.
          inputSchema: toWireJson(t.inputSchema) as Tool["inputSchema"],
          ...(t.outputSchema
            ? { outputSchema: toWireJson(t.outputSchema) as NonNullable<Tool["outputSchema"]> }
            : {}),
          ...(t.annotations ? { annotations: t.annotations } : {}),
          ...(t.meta ? { _meta: t.meta } : {}),
        })),
    };
  };

  const callTool = async (request: CallToolRequest, ask: TaskAsk): Promise<ToolCallAnswer> => {
    const { name, arguments: args } = request.params;

    if (!runtime || !identityId) {
      throw mcpError(
        ProtocolErrorCode.MethodNotFound,
        "tools/call not available (runtime not wired)",
      );
    }

    // ── Stage 1: a call that names a source is held to that app's scope (MCP
    // Apps visibility). Naming a source only narrows reach, so it is checked
    // for any caller; whether the call is an app's is decided below.
    const appSource = scopedSourceName(request.params._meta);
    logToolCall(name, appSource, requestCtx, wsId, identityId);
    if (appSource !== undefined) {
      const refused = await assertAppMayCall(
        name,
        (args ?? {}) as Record<string, unknown>,
        appSource,
        runtime,
        wsId,
        identityId,
      );
      if (refused) return refused;
    }

    // ── Stage 2: parse the namespaced tool name + route via orchestrator
    //
    // Strict invariant — no fallback to a "current workspace." Names are bare,
    // and the SOURCE SEGMENT picks the door: a kernel identity source or the
    // `my_` marker goes through the identity door (below); anything else
    // dispatches into the request's own workspace, whose id comes from the
    // URL and never from the name. An identity-door name whose
    // source is not a kernel identity source surfaces as `-32602 Invalid
    // params` with `error.data.reason: "unknown_identity_source"`. Truly malformed names
    // (empty, empty tool, bad `ws_` id) surface as `invalid_tool_name`. Either
    // way the client gets a meaningful reason and the call never silently
    // routes. Each orchestrator error class maps to a distinct response shape
    // (the wall's denial, `WorkspaceToolUnavailable`, carries the
    // `workspace_access_denied` reason).
    let routed: Awaited<ReturnType<typeof routeToolCall>>;
    try {
      routed = await routeToolCall({
        identityId,
        namespacedName: name,
        workspaceId: wsId,
        runtime,
      });
    } catch (err) {
      mapRouteToolError(err);
    }

    // ── Stage 3: every call that is not an app's is an agent's, held to "model"
    const appCall = isAppCall(appSource, requestCtx);
    if (!appCall) {
      await assertAgentMayCall(routed.source, routed.toolName, name);
    }

    const clientName = outsideClientName(appCall, ask.clientName);
    const dispatch = toolDispatch(runtime, name, appCall, clientName);

    // Identity request (bare `<source>__<tool>`): dispatch against the caller's
    // identity, no workspace. See `executeIdentityToolCall` for the rationale.
    if (routed.kind === "identity") {
      return executeIdentityToolCall(
        routed,
        name,
        args,
        ask,
        features,
        requestCtx,
        runtime,
        appCall,
        dispatch,
        clientName,
      );
    }
    return executeWorkspaceToolCall(
      routed,
      name,
      args,
      appSource,
      ask,
      runtime,
      features,
      requestCtx,
      dispatch,
    );
  };

  // ── resources/list ────────────────────────────────────────────────
  //
  // Walled to the request's workspace, exactly like `tools/list`: only that
  // one workspace's sources are enumerated. NEVER a sweep across every
  // workspace the identity belongs to — that was the cross-workspace read hole
  // the wall exists to close. Per-source errors are swallowed so one bad source
  // doesn't kill the listing.
  //
  // One source, when `_meta` names it (`RESOURCE_SOURCE_META_KEY`): that is how
  // the iframe bridge asks for an app's own server, and the listing is that
  // server's, cursor and `nextCursor` passed straight through. Without it, the
  // listing an MCP client gets is what `resources/read` resolves: the caller's
  // identity sources (conversations, files, tasks), each in the identity
  // request context, then the request's one workspace, all in a single
  // response (no `cursor` plumbing across sources).
  const listResources = async (request: ListResourcesRequest): Promise<ListResourcesResult> => {
    const scoped = scopedSourceName(request.params?._meta);
    if (scoped !== undefined) {
      const empty: ListResourcesResult = { resources: [] };
      return fromOneSource(runtime, requestCtx, scoped, empty, (client) =>
        // Page-level on purpose: the SDK's `listResources()` without a cursor
        // aggregates every page, and a scoped listing passes the source's own
        // pagination through.
        client.request({
          method: "resources/list",
          params: cursorParams(request.params?.cursor) ?? {},
        }),
      );
    }

    const resources: Resource[] = [];
    if (!runtime || !identityId) return { resources };

    const identityReqCtx: RequestContext = {
      identity: requestCtx.identity ?? null,
      workspaceId: wsId,
    };
    for (const sourceName of IDENTITY_SOURCES) {
      const src = runtime.getIdentitySource(sourceName);
      await runWithRequestContext(identityReqCtx, () => collectSourceResources(src, resources));
    }
    // The caller's files, from the files contract's `list` (the plugin lists
    // only its screen as a resource).
    resources.push(
      ...(await listFileResources(runtime, {
        workspaceId: wsId,
        ownerId: runtime.resolveRequestUserId(requestCtx.identity ?? undefined),
      })),
    );

    let wsRegistry: ToolRegistry;
    try {
      wsRegistry = await runtime.ensureWorkspaceRegistry(wsId);
    } catch {
      return { resources };
    }
    for (const src of wsRegistry.getSources()) {
      await collectSourceResources(src, resources);
    }
    return { resources };
  };

  // ── resources/templates/list ──────────────────────────────────────
  //
  // The same wall, the same one-source scoping and the same single-response
  // workspace-wide listing as `resources/list`. A scoped listing is that
  // server's own, passed through. `files://{id}` is the host's to advertise, as
  // `files://` is its to read (CONTRACT.md §10.4): it heads the door's own
  // listing while files are on.
  const listResourceTemplates = async (
    request: ListResourceTemplatesRequest,
  ): Promise<ListResourceTemplatesResult> => {
    const empty: ListResourceTemplatesResult = { resourceTemplates: [] };
    const scoped = scopedSourceName(request.params?._meta);
    if (scoped !== undefined) {
      return fromOneSource(runtime, requestCtx, scoped, empty, (client) =>
        client.request({
          method: "resources/templates/list",
          params: cursorParams(request.params?.cursor) ?? {},
        }),
      );
    }

    if (!runtime || !identityId) return empty;
    let wsRegistry: ToolRegistry;
    try {
      wsRegistry = await runtime.ensureWorkspaceRegistry(wsId);
    } catch {
      return empty;
    }
    const resourceTemplates = hostTemplates(runtime);
    for (const src of wsRegistry.getSources()) {
      const client = mcpClientOf(src);
      if (!client) continue;
      try {
        resourceTemplates.push(...(await client.listResourceTemplates()).resourceTemplates);
      } catch {
        // Serves no templates, or a transport hiccup — one source never kills the listing.
      }
    }
    return { resourceTemplates };
  };

  // ── resources/read ────────────────────────────────────────────────
  //
  // One source, when `_meta` names it (`RESOURCE_SOURCE_META_KEY`): the source
  // a listing scoped by the same key reaches, and nothing else. That is how the
  // iframe bridge reads for an app — every iframe's requests reach `/mcp` as one
  // client, so the key is the only thing that says which app is reading.
  //
  // Without it, identity resources (files, conversations, tasks) resolve
  // first (below), then the request's one workspace — never a sweep across
  // every workspace the identity belongs to. We deliberately do not distinguish "doesn't exist" from "exists
  // but out of reach": per MCP spec guidance, avoid leaking existence.
  const readResource = async (request: ReadResourceRequest): Promise<ReadResourceResult> => {
    const uri = request.params.uri;
    if (!runtime || !identityId) {
      throw mcpError(RESOURCE_NOT_FOUND_CODE, `Resource not found: ${uri}`, { uri });
    }

    // `files://` is the host's to answer at every door, scoped to a source or
    // not: the files plugin never serves one (CONTRACT.md §5, §10.4).
    if (uri.startsWith(`${FILE_URI_SCHEME}://`)) {
      return readFileAtDoor(runtime, uri, {
        workspaceId: wsId,
        ownerId: runtime.resolveRequestUserId(requestCtx.identity ?? undefined),
      });
    }

    const scoped = scopedSourceName(request.params._meta);
    if (scoped !== undefined) return readFromOneSource(runtime, requestCtx, scoped, uri);

    // Identity sources (files, conversations, tasks) are owned by the
    // user and live OUTSIDE every workspace registry, so the workspace sweep
    // below can't see them — `files://<id>` would never resolve. Try them
    // first, within the identity request context so the source reads the
    // caller's own data (the files source resolves its store via
    // `getCurrentIdentity()`, mirroring the identity-door tools/call path).
    const identityReqCtx: RequestContext = {
      identity: requestCtx.identity ?? null,
      // Workspace-owned identity data (`files://` etc.) resolves in the
      // session's workspace.
      workspaceId: wsId,
    };
    const identityResult = await readResourceFromIdentitySources(runtime, uri, identityReqCtx);
    if (identityResult) return identityResult;

    // Walled to the request's workspace. NEVER a sweep across every
    // workspace the identity belongs to.
    const wsResult = await readResourceFromWorkspace(runtime, uri, wsId);
    if (wsResult) return wsResult;

    // The URI resolved in neither the caller's identity sources nor the
    // focused workspace. Per MCP spec, raise a JSON-RPC error — the SDK
    // transport converts it into a proper `error` envelope.
    throw mcpError(RESOURCE_NOT_FOUND_CODE, `Resource not found: ${uri}`, { uri });
  };

  return { listTools, callTool, listResources, listResourceTemplates, readResource };
}

const SkillsListParamsSchema = z.looseObject({ cursor: z.string().optional() }).optional();
const SkillsGetParamsSchema = z.looseObject({ uri: z.string() });
/**
 * The cache hints on a listing the door assembles from the workspace's
 * connectors (`skills/*`, `prompts/list`): stale at once, since a connector can
 * change what it serves, and never shared across callers.
 */
const DOOR_CACHE_HINTS = { ttlMs: 0, cacheScope: "private" } as const;

/**
 * The workspace's MCP connectors, in name order. The kernel's own apps sit in
 * every workspace registry too, and are not connectors: their instructions are
 * `platformInstructions`.
 */
async function workspaceConnectors(runtime: Runtime, wsId: string): Promise<McpSource[]> {
  let registry: ToolRegistry;
  try {
    registry = await runtime.ensureWorkspaceRegistry(wsId);
  } catch {
    return [];
  }
  return registry
    .getSources()
    .filter(
      (src): src is McpSource =>
        src instanceof McpSource && runtime.getKernelSource(src.name) !== src,
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The instructions `/mcp/<wsId>` serves: the platform apps' own, then each of
 * the workspace's connectors', under its source name and contained. A client
 * reaches no connector directly, so this is the only place it learns how a
 * connector's tools are meant to be used, and its model sees them as
 * `<source>__<tool>`, not by the names the connector's text uses.
 */
async function doorInstructions(
  runtime: Runtime | null,
  wsId: string,
): Promise<string | undefined> {
  if (!runtime) return undefined;
  const parts: string[] = [];
  const platform = runtime.platformInstructions();
  if (platform) parts.push(platform);
  for (const source of await workspaceConnectors(runtime, wsId)) {
    const text = source.getInstructions()?.trim();
    if (!text) continue;
    parts.push(
      `## Connector \`${source.name}\`\n\nIts tools are named \`${source.name}__<tool>\` here.\n\n${wrapContained("connector-instructions", text)}`,
    );
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * The skills the workspace's connectors serve (SEP-2640), by `SKILL.md` URI. An
 * entry the extension does not allow is dropped. A URI two connectors serve is
 * left out: `resources/read` would answer it from whichever it reached first.
 */
async function workspaceSkills(
  runtime: Runtime | null,
  wsId: string,
): Promise<Map<string, SkillEntry>> {
  const skills = new Map<string, SkillEntry>();
  if (!runtime) return skills;
  const shared = new Set<string>();
  for (const source of await workspaceConnectors(runtime, wsId)) {
    if (source.skillsDiscovery() === "none") continue;
    for (const raw of (await source.listSkills()).entries) {
      const entry = parseSkillEntry(raw);
      if (!entry) continue;
      if (skills.has(entry.uri)) shared.add(entry.uri);
      else skills.set(entry.uri, entry);
    }
  }
  for (const uri of shared) {
    skills.delete(uri);
    log.warn(
      `[mcp] skill served by more than one connector, left out uri=${JSON.stringify(uri)} ws=${wsId}`,
    );
  }
  return skills;
}

/**
 * The prompts the workspace's connectors serve, each named
 * `<source>__<prompt>` as its tools are, so two connectors' prompts of one name
 * stay apart. A connector that declares no `prompts` capability is not asked,
 * and one that fails to answer is left out of the listing.
 */
async function workspacePrompts(runtime: Runtime | null, wsId: string): Promise<Prompt[]> {
  if (!runtime) return [];
  const prompts: Prompt[] = [];
  for (const source of await workspaceConnectors(runtime, wsId)) {
    const client = source.getServerCapabilities()?.prompts ? source.getClient() : null;
    if (!client) continue;
    try {
      // A listing names no person, as every connector listing does.
      for (const prompt of (await runForNoOne(() => client.listPrompts())).prompts) {
        prompts.push({ ...prompt, name: `${source.name}__${prompt.name}` });
      }
    } catch (err) {
      log.debug(
        "mcp",
        `prompts/list source=${source.name} error=${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return prompts;
}

/**
 * The connector a `<source>__<prompt>` name reaches, and the name the connector
 * knows the prompt by. A name no workspace connector serving prompts answers
 * to is refused as an unknown prompt.
 */
async function promptConnector(
  runtime: Runtime | null,
  wsId: string,
  name: string,
): Promise<{
  source: McpSource;
  client: NonNullable<ReturnType<McpSource["getClient"]>>;
  name: string;
}> {
  const { sourcePrefix, bareToolName: bare, hasSeparator } = splitInnerToolName(name);
  const source =
    runtime && hasSeparator && bare.length > 0
      ? (await workspaceConnectors(runtime, wsId)).find((src) => src.name === sourcePrefix)
      : undefined;
  const client = source?.getServerCapabilities()?.prompts ? source.getClient() : null;
  if (!source || !client) {
    throw mcpError(ProtocolErrorCode.InvalidParams, `Unknown prompt: ${name}`);
  }
  return { source, client, name: bare };
}

/**
 * `prompts/get`: the prompt from the connector that serves it, carrying the
 * caller's side of the protocol as a `tools/call` does: the caller's
 * capabilities in place of the runtime's, and on a retry its answers and the
 * connector's echoed state. An `input_required` answer comes back relayed
 * (`relayInputRequired`), every other answer as the connector gave it.
 */
async function getPrompt(
  runtime: Runtime | null,
  wsId: string,
  params: GetPromptRequest["params"],
  caller: Pick<McpCaller, "capabilities" | "inputResponses" | "requestState">,
): Promise<GetPromptResult | InputRequiredResult> {
  const { source, client, name } = await promptConnector(runtime, wsId, params.name);
  const result: GetPromptResult | InputRequiredResult = await client.getPrompt(
    {
      name,
      ...(params.arguments ? { arguments: params.arguments } : {}),
      ...(caller.inputResponses ? { inputResponses: caller.inputResponses } : {}),
      ...(caller.requestState !== undefined ? { requestState: caller.requestState } : {}),
      _meta: { [CLIENT_CAPABILITIES_META_KEY]: caller.capabilities },
    },
    { allowInputRequired: true },
  );
  if (!runtime || !isInputRequiredResult(result)) return result;
  return relayInputRequired(result, source.name, runtime, { kind: "workspace", wsId });
}

/** The answer for a reference that has nothing to complete. */
const NO_COMPLETIONS: CompleteResult = { completion: { values: [], hasMore: false } };

/**
 * `completion/complete`: asked of the connector that owns the reference. A
 * prompt reference names its connector, as `prompts/get` does; a resource
 * template reference reaches the connector that lists that template. A
 * connector that declares no `completions` capability has nothing to suggest.
 */
async function complete(
  runtime: Runtime | null,
  wsId: string,
  params: CompleteRequest["params"],
): Promise<CompleteResult> {
  const { ref, ...rest } = params;
  if (ref.type === "ref/prompt") {
    const { source, client, name } = await promptConnector(runtime, wsId, ref.name);
    if (!source.getServerCapabilities()?.completions) return NO_COMPLETIONS;
    return client.complete({ ...rest, ref: { ...ref, name } });
  }
  for (const source of runtime ? await workspaceConnectors(runtime, wsId) : []) {
    const templates = await source.resourceTemplates();
    if (!templates.some((t) => t.uriTemplate === ref.uri)) continue;
    const client = source.getServerCapabilities()?.completions ? source.getClient() : null;
    return client ? client.complete(params) : NO_COMPLETIONS;
  }
  throw mcpError(ProtocolErrorCode.InvalidParams, `Unknown resource template: ${ref.uri}`);
}

/**
 * The SDK v2 `Server` built for one request by `createMcpHandler`, which
 * answers `server/discover` and serves the request under its `_meta` envelope.
 * Tasks are the tasks extension (SEP-2663), advertised in `server/discover`: a
 * `tools/call` whose client capabilities name it may be answered with a flat
 * task, and `McpServerHost.handle` answers the polls.
 */
function createServer(
  runtime: Runtime | null,
  features: ResolvedFeatures,
  requestCtx: McpRequestContext,
  roundKey: Uint8Array,
  instructions: string | undefined,
): Server {
  const rounds = createRequestStateCodec<CallerRound>({
    key: roundKey,
    bind: () => `${requestCtx.identity?.id ?? ""}\0${requestCtx.workspaceId}`,
  });
  const server = new Server(
    { name: "nimblebrain", version: MCP_SERVER_VERSION },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        completions: {},
        ...(runtime ? { extensions: { [TASKS_EXTENSION_ID]: {}, [SKILLS_EXTENSION_ID]: {} } } : {}),
      },
      ...(instructions ? { instructions } : {}),
      requestState: { verify: (state, ctx) => rounds.verify(state, ctx) },
    },
  );
  const handlers = createHandlers(runtime, features, requestCtx);
  server.setRequestHandler("tools/list", () => handlers.listTools());
  // SEP-2640: the workspace's connectors' skills, in one page, as cacheable
  // results. Each file reads through `resources/read`, which reaches the
  // connector that serves it.
  server.setRequestHandler("skills/list", { params: SkillsListParamsSchema }, async (params) => {
    if (params?.cursor !== undefined) {
      throw mcpError(ProtocolErrorCode.InvalidParams, `Unknown cursor: ${params.cursor}`);
    }
    const skills = await workspaceSkills(runtime, requestCtx.workspaceId);
    return { skills: [...skills.values()], ...DOOR_CACHE_HINTS };
  });
  server.setRequestHandler("skills/get", { params: SkillsGetParamsSchema }, async (params) => {
    const skill = (await workspaceSkills(runtime, requestCtx.workspaceId)).get(params.uri);
    if (!skill) throw mcpError(ProtocolErrorCode.InvalidParams, `Unknown skill URI: ${params.uri}`);
    return { skill, ...DOOR_CACHE_HINTS };
  });
  server.setRequestHandler("tools/call", async (request, ctx) => {
    // The SDK types the lifted envelope as `{}`; its keys are the reserved
    // `_meta` names, the client capabilities among them.
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? {}) as ClientCapabilities;
    // Verified and bound to this (identity, workspace) by `rounds` before the
    // handler runs; the tool and arguments it names are checked here.
    const round = roundFor(
      ctx.mcpReq.requestState<CallerRound>(),
      "tools/call",
      request.params.name,
      request.params.arguments,
    );
    const progressToken = ctx.mcpReq._meta?.progressToken;
    const caller: McpCaller = {
      capabilities,
      ...(ctx.mcpReq.inputResponses ? { inputResponses: ctx.mcpReq.inputResponses } : {}),
      ...(round?.state !== undefined ? { requestState: round.state } : {}),
      ...(progressToken !== undefined
        ? {
            onProgress: (progress) => {
              ctx.mcpReq
                .notify({
                  method: "notifications/progress",
                  params: { progressToken, ...progress },
                })
                .catch(() => {});
            },
          }
        : {}),
    };
    const result = await handlers.callTool(request, {
      optedIn: optsInToTasks(capabilities),
      clientName: clientNameOf(envelope),
      caller,
    });
    if (isInputRequiredResult(result)) {
      // The connector's state goes back to the client sealed with the tool,
      // its arguments and the caller, so it returns only on this caller's
      // retry of this call.
      const { requestState: state, ...rest } = result;
      // The handler is typed to answer a `CallToolResult`; an `input_required`
      // answer is the other result 2026-07-28 allows, and the SDK sends it as given.
      // biome-ignore lint/plugin/double-cast: an `input_required` result, which `CallToolResult` does not admit
      return {
        ...rest,
        requestState: await rounds.mint(
          {
            method: "tools/call",
            name: request.params.name,
            args: argsDigest(request.params.arguments),
            ...(state !== undefined ? { state } : {}),
          },
          ctx,
        ),
      } as unknown as CallToolResult;
    }
    // The SDK types a `tools/call` result as the tool's own; a SEP-2663 task
    // is the other result the extension allows, and the SDK sends it as given.
    return result as CallToolResult;
  });
  // The workspace's connectors' prompts, in one page, each under its source.
  server.setRequestHandler("prompts/list", async (request) => {
    if (request.params?.cursor !== undefined) {
      throw mcpError(ProtocolErrorCode.InvalidParams, `Unknown cursor: ${request.params.cursor}`);
    }
    const prompts = await workspacePrompts(runtime, requestCtx.workspaceId);
    return { prompts, ...DOOR_CACHE_HINTS };
  });
  server.setRequestHandler("prompts/get", async (request, ctx) => {
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? {}) as ClientCapabilities;
    const { name, arguments: args } = request.params;
    const round = roundFor(ctx.mcpReq.requestState<CallerRound>(), "prompts/get", name, args);
    const result = await getPrompt(runtime, requestCtx.workspaceId, request.params, {
      capabilities,
      ...(ctx.mcpReq.inputResponses ? { inputResponses: ctx.mcpReq.inputResponses } : {}),
      ...(round?.state !== undefined ? { requestState: round.state } : {}),
    });
    if (!isInputRequiredResult(result)) return result;
    // Sealed as a tool call's round is, so it returns only on this caller's
    // retry of this prompt with these arguments.
    const { requestState: state, ...rest } = result;
    // The handler is typed to answer a `GetPromptResult`; an `input_required`
    // answer is the other result 2026-07-28 allows, and the SDK sends it as given.
    // biome-ignore lint/plugin/double-cast: an `input_required` result, which `GetPromptResult` does not admit
    return {
      ...rest,
      requestState: await rounds.mint(
        {
          method: "prompts/get",
          name,
          args: argsDigest(args),
          ...(state !== undefined ? { state } : {}),
        },
        ctx,
      ),
    } as unknown as GetPromptResult;
  });
  server.setRequestHandler("completion/complete", (request) =>
    complete(runtime, requestCtx.workspaceId, request.params),
  );
  server.setRequestHandler("resources/list", (request) => handlers.listResources(request));
  server.setRequestHandler("resources/templates/list", (request) =>
    handlers.listResourceTemplates(request),
  );
  server.setRequestHandler("resources/read", (request) => handlers.readResource(request));
  return server;
}

/** The templates the host itself advertises at the door: `files://{id}` while files are on. */
function hostTemplates(runtime: Runtime): ListResourceTemplatesResult["resourceTemplates"] {
  return runtime.getFiles() ? [{ ...FILE_URI_TEMPLATE }] : [];
}

// ── /mcp CallTool + resource dispatch helpers ──────────────────────────────

type IdentityRoute = Extract<Awaited<ReturnType<typeof routeToolCall>>, { kind: "identity" }>;
type WorkspaceRoute = Extract<Awaited<ReturnType<typeof routeToolCall>>, { kind: "workspace" }>;
type TaskAwareSourceHandle = NonNullable<ReturnType<ToolRegistry["findTaskAwareSource"]>>;

/**
 * What a `tools/call` asks of the task machinery: whether the request opts in
 * to the tasks extension, so the door tasks a call to a tool that can run as one.
 */
type TaskAsk = {
  clientName?: string;
  optedIn: boolean;
  /** The client's side of the protocol, forwarded to a connector the call runs inline on. */
  caller?: McpCaller;
};

/**
 * The `requestState` the door hands a client with an `input_required` answer:
 * the tool and argument digest it was minted for and the connector's own
 * state, sealed and bound to the caller's (identity, workspace) by the
 * per-request codec in `createServer`. Every connector shares one connection
 * per workspace source, so the connector cannot tell whose state it minted;
 * the seal is what keeps one caller's round from being replayed by another, or
 * on a call with other arguments.
 */
interface CallerRound {
  /** The request the round belongs to, so a tool's round is never a prompt's. */
  method: "tools/call" | "prompts/get";
  /** The tool or prompt name the client called. */
  name: string;
  /** `argsDigest` of the call's arguments. */
  args: string;
  state?: string;
}

/**
 * The verified round a retry presents, refused with `-32602` unless it was
 * minted for this request, name and arguments.
 */
function roundFor(
  round: CallerRound | undefined,
  method: CallerRound["method"],
  name: string,
  args: Record<string, unknown> | undefined,
): CallerRound | undefined {
  if (
    round &&
    (round.method !== method || round.name !== name || round.args !== argsDigest(args))
  ) {
    throw mcpError(ProtocolErrorCode.InvalidParams, "requestState belongs to another request");
  }
  return round;
}

type Dispatch = <T extends object>(ctx: RequestContext, execute: () => Promise<T>) => Promise<T>;

/**
 * Run one dispatched call in its request context and record it: one
 * `bridge.tool.done`, the call record every door outside a run emits, which the
 * workspace log, metrics and analytics read. Only a dispatch is recorded (role,
 * permission and capability refusals run no tool), and a request for input is
 * an intermediate answer: only the completed retry is recorded.
 */
function toolDispatch(
  runtime: Runtime,
  name: string,
  appCall: boolean,
  clientName?: string,
): Dispatch {
  const via = appCall ? "app" : "mcp";
  return (ctx, execute) =>
    runWithRequestContext(ctx, async () => {
      const start = performance.now();
      let ok: boolean | undefined = false;
      let usage: ToolUsageItem[] | null = null;
      try {
        const result = await execute();
        ok = callOutcome(result);
        // A task's acceptance carries no report; its outcome does (`tasks/get`).
        if ("_meta" in result) usage = readUsageReport(result._meta);
        return result;
      } finally {
        if (ok !== undefined) {
          const ms = Math.round(performance.now() - start);
          recordDoorCall(runtime, ctx, {
            name,
            ok,
            ms,
            via,
            ...(clientName ? { clientName } : {}),
            ...(usage ? { usage } : {}),
          });
        }
      }
    });
}

/** Whether a dispatched call succeeded, or `undefined` for a request for input, which completes on its retry. */
function callOutcome(result: object): boolean | undefined {
  if ("inputRequired" in result && result.inputRequired) return undefined;
  return !("isError" in result && result.isError);
}

/** Emit the call's `bridge.tool.done`. Recording a call never changes its answer. */
function recordDoorCall(
  runtime: Runtime,
  ctx: RequestContext,
  call: {
    name: string;
    ok: boolean;
    ms: number;
    via: "app" | "mcp";
    clientName?: string;
    usage?: ToolUsageItem[];
  },
): void {
  const { clientName, ...rest } = call;
  try {
    runtime.getEventSink().emit({
      type: "bridge.tool.done",
      data: {
        ...rest,
        id: `mcp_${crypto.randomUUID().slice(0, 8)}`,
        userId: ctx.identity?.id ?? null,
        workspaceId: ctx.workspaceId ?? null,
        ...(clientName && call.via === "mcp" ? { clientName } : {}),
      },
    });
  } catch {
    // A failing sink must not turn a completed call into an error.
  }
}

/**
 * A `tools/call` answer: the tool's result, the task it runs as, or the input
 * the connector needs from the client first.
 */
type ToolCallAnswer = CallToolResult | ModernCreateTaskResult | InputRequiredResult;

/** Whether the call runs as a task: the request opted in and the tool can run as one. */
function runsAsTask(
  ask: TaskAsk,
  taskSupport: "optional" | "required" | "forbidden" | undefined,
): boolean {
  return ask.optedIn && (taskSupport === "optional" || taskSupport === "required");
}

/**
 * Where a task request resolves: the request's (workspace, identity), and the
 * task-aware connectors it can reach in that workspace. Null without a runtime
 * or an identity, which reach no task. A task's (workspace, identity, source)
 * owner is checked against the request's.
 */
function modernTaskContext(
  runtime: Runtime | null,
  requestCtx: McpRequestContext,
  recordTaskUsage: (usage: TaskUsage) => void,
): ModernTaskContext | null {
  const identityId = requestCtx.identity?.id;
  if (!runtime || !identityId) return null;
  const wsId = requestCtx.workspaceId;
  return {
    workspaceId: wsId,
    identityId,
    findSource: (name) =>
      runtime.getRegistryForWorkspace(wsId).findTaskAwareSource(name) as TaskAwareSource | null,
    recordTaskUsage,
  };
}

/**
 * A source's answer to a call: its result, or the `input_required` it carries,
 * relayed for the outside client (`relayInputRequests`): each elicitation names
 * the connector by its display name.
 */
async function toToolCallAnswer(
  result: ToolResult,
  connector: string,
  runtime: Runtime,
  owner?: CatalogOwner,
): Promise<CallToolResult | InputRequiredResult> {
  if (!result.inputRequired) return toCallToolResult(result);
  return relayInputRequired(
    { resultType: "input_required", ...result.inputRequired },
    connector,
    runtime,
    owner,
  );
}

/**
 * A connector's `input_required` answer as the outside client receives it:
 * each elicitation names the connector by its display name
 * (`relayInputRequests`), and the connector's state is left for the caller to seal.
 */
async function relayInputRequired(
  result: InputRequiredResult,
  connector: string,
  runtime: Runtime,
  owner?: CatalogOwner,
): Promise<InputRequiredResult> {
  const { inputRequests, requestState } = result;
  if (!inputRequests) return result;
  const label = (await runtime.connectorTitles(owner)).get(connector) ?? connector;
  return {
    resultType: "input_required",
    inputRequests: relayInputRequests(inputRequests, label),
    ...(requestState !== undefined ? { requestState } : {}),
  };
}

/** Shape a run ToolResult into an MCP CallToolResult, preserving optional structuredContent. */
function toCallToolResult(result: ToolResult) {
  return {
    content: result.content,
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent }
      : {}),
    isError: result.isError,
  };
}

/**
 * Map an orchestrator routing error to its MCP JSON-RPC error, re-throwing
 * anything unrecognized. Each error class maps to a distinct response shape;
 * `error.data.reason` carries the precise classification. (The wall's denial,
 * `WorkspaceToolUnavailable`, arrives as `WorkspaceAccessDenied` and carries the
 * `workspace_access_denied` reason.)
 */
// Exported for `test/unit/orchestrator/route-error-mapping.test.ts`,
// which asserts both doors report the same `data.reason`. Testing the mapper
// directly is the only way to catch an error class that is thrown but unmapped —
// a route-layer assertion passes while the caller still receives nothing.
export function mapRouteToolError(err: unknown): never {
  if (err instanceof UnknownNamespacedToolName) {
    // Pass the error's own text through: for the retired `ws_<id>-` form it names
    // the bare tool to call instead, and a fixed string would leave an external
    // client with no way to recover.
    throw mcpError(ProtocolErrorCode.InvalidParams, err.message, {
      reason: "invalid_tool_name",
      input: err.input,
      parse: err.reason,
    });
  }
  if (err instanceof WorkspaceAccessDenied) {
    // No spec-blessed JSON-RPC code for "permission denied", but
    // `-32603 Internal error` is too broad — the call IS well-formed, it just
    // isn't allowed for this identity. The MCP draft's tasks spec sets the
    // precedent of using `-32602` for owner-mismatch task lookups; we mirror
    // that here so a misrouted call doesn't get classified as a server bug.
    throw mcpError(ProtocolErrorCode.InvalidParams, `Access denied to workspace "${err.wsId}"`, {
      reason: "workspace_access_denied",
      wsId: err.wsId,
    });
  }
  if (err instanceof UnknownToolSource) {
    throw mcpError(
      ProtocolErrorCode.MethodNotFound,
      `No tool source "${err.sourceName}" in workspace "${err.wsId}"`,
      {
        reason: "unknown_tool_source",
        wsId: err.wsId,
        sourceName: err.sourceName,
        toolName: err.toolName,
      },
    );
  }
  if (err instanceof UnknownIdentitySource) {
    throw mcpError(
      ProtocolErrorCode.InvalidParams,
      `No identity source "${err.sourceName}" for "${err.toolName}"`,
      { reason: "unknown_identity_source", toolName: err.toolName },
    );
  }
  if (err instanceof ConnectorGrantDenied) {
    throw mcpError(
      ProtocolErrorCode.InvalidParams,
      `Personal connector "${err.connector}" is not granted to this workspace`,
      { reason: "connector_grant_denied", connector: err.connector, wsId: err.workspaceId },
    );
  }
  throw err;
}

/**
 * Dispatch an identity-scoped `/mcp` tools/call (bare `<source>__<tool>`)
 * against the caller's identity, in the request's workspace. Entity reads are
 * gated by `canAccess` in the handler.
 *
 * A kernel identity source with a task surface (`tasks__run`) runs as a
 * task when the client opts in to the tasks extension:
 * the answer is a flat task whose id names the source beside the source's own
 * task id (the run id). Every other call runs inline.
 */
async function executeIdentityToolCall(
  routed: IdentityRoute,
  name: string,
  args: Record<string, unknown> | undefined,
  ask: TaskAsk,
  features: ResolvedFeatures,
  requestCtx: McpRequestContext,
  runtime: Runtime,
  /** Whether an app view in the first-party shell made the call (`isAppCall`). */
  appCall: boolean,
  dispatch: Dispatch,
  /** The outside client's own name for itself, when it gave one (`clientNameOf`). */
  clientName?: string,
): Promise<ToolCallAnswer> {
  const fullName = routed.toolName;
  if (!isToolEnabled(fullName, features)) {
    return {
      content: [{ type: "text" as const, text: `Tool "${name}" is disabled` }],
      isError: true,
    };
  }
  // Role-gate at DISPATCH, not just surfacing — the workspace branch and the
  // REST handler both do, and surfacing already hides role-gated identity
  // tools, so a crafted bare `tools/call` must not slip past. (No identity tool
  // is role-gated today; this closes the gap before files/tasks land an
  // admin-gated one.)
  if (!isToolVisibleToRole(fullName, requestCtx.identity?.orgRole)) {
    return {
      content: [{ type: "text" as const, text: `Tool "${name}" is not available` }],
      isError: true,
    };
  }
  const { sourcePrefix, bareToolName: bare } = splitInnerToolName(fullName);

  // Per-tool `disallow` gate for a personal connector reached via the identity
  // door — honor the OWNER'S policy (`policyOwner`, stamped at routing), the same
  // policy the workspace door consults at home, so a shared room is never more
  // capable than home. Kernel identity sources have no `policyOwner` and are
  // skipped.
  if (routed.policyOwner) {
    const denied = await assertToolAllowed(
      runtime.getPermissionStore(),
      routed.policyOwner,
      sourcePrefix,
      bare,
    );
    if (denied) return toCallToolResult(denied);
  }

  const identityCtx: RequestContext = {
    identity: requestCtx.identity ?? null,
    // Workspace-owned identity data resolves in the request's workspace,
    // consistent with the resources wall.
    workspaceId: requestCtx.workspaceId,
    ...(appCall ? { shellCall: true } : {}),
    ...(clientName ? { clientName } : {}),
  };

  const idResult = await dispatch(identityCtx, () =>
    routed.source.execute(bare, (args ?? {}) as Record<string, unknown>, undefined, {
      ...(ask.caller ? { caller: ask.caller } : {}),
    }),
  );
  const caller = requestCtx.identity?.id;
  return toToolCallAnswer(
    idResult,
    routed.source.name,
    runtime,
    caller ? { kind: "person", userId: caller } : undefined,
  );
}

/**
 * Dispatch a workspace-scoped `/mcp` tools/call (bare `<source>__<tool>`):
 * feature + role gating, connector permission gate, tool-level task
 * negotiation, then the task-augmented or inline execution path. The workspace
 * is the request's own (carried on `routed.context`), never from the tool name.
 */
async function executeWorkspaceToolCall(
  routed: WorkspaceRoute,
  name: string,
  args: Record<string, unknown> | undefined,
  /** The calling view's server when an app made the call, else undefined. */
  appSource: string | undefined,
  ask: TaskAsk,
  runtime: Runtime,
  features: ResolvedFeatures,
  requestCtx: McpRequestContext,
  dispatch: Dispatch,
): Promise<ToolCallAnswer> {
  const { context: workspaceContext, toolName: innerToolName, source } = routed;

  // Feature gating + role visibility on the BARE tool name (post-parse).
  if (!isToolEnabled(innerToolName, features)) {
    return {
      content: [{ type: "text" as const, text: `Tool "${name}" is disabled` }],
      isError: true,
    };
  }
  if (!isToolVisibleToRole(innerToolName, requestCtx.identity?.orgRole)) {
    return {
      content: [{ type: "text" as const, text: `Tool "${name}" is not available` }],
      isError: true,
    };
  }

  // Decompose `<source>__<tool>` through the one grammar every door shares.
  //
  // A name with no separator names no source. It cannot arrive here — the
  // orchestrator refuses one with `UnknownToolSource` before this function is
  // reached — so `null` is the honest value for "no source to gate or negotiate
  // tasks against" rather than a case with behavior to describe.
  const { sourcePrefix, bareToolName: localName, hasSeparator } = splitInnerToolName(innerToolName);
  const sourceName = hasSeparator ? sourcePrefix : null;
  const wsId = workspaceContext.workspaceId;

  // Connector permission gate. Runs BEFORE the task-vs-inline negotiation below
  // so an operator's `disallow` is honored whether or not the tool is
  // task-augmented — a disallowed task tool must be denied just like an inline
  // one. Mirrors the engine door (`IdentityToolRouter`) and the REST registry
  // gate, so all three doors enforce the same workspace policy.
  if (sourceName) {
    const denied = await connectorGateDenial(
      runtime,
      wsId,
      requestCtx,
      sourceName,
      localName,
      args,
      appSource,
    );
    if (denied) return toCallToolResult(denied);
  }

  const wsRegistry = runtime.getRegistryForWorkspace(wsId);
  const taskAwareSource = sourceName ? wsRegistry.findTaskAwareSource(sourceName) : null;
  const taskSupport = await resolveTaskSupport(taskAwareSource, innerToolName);
  const asTask = runsAsTask(ask, taskSupport);

  if (taskSupport === "required" && !asTask) {
    // The answer for a call that needs a capability the request did not
    // declare, naming it so the client can opt in and retry.
    throw new MissingRequiredClientCapabilityError(
      { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
      `Tool ${name} runs only as a task; declare the ${TASKS_EXTENSION_ID} extension to call it`,
    );
  }

  // Build per-request context for AsyncLocalStorage (concurrency-safe). The
  // workspace ID is derived from the parsed namespace — NOT from any
  // per-connection state. This is the per-call routing the orchestrator exists
  // to enforce.
  const reqCtx: RequestContext = {
    identity: requestCtx.identity ?? null,
    workspaceId: wsId,
  };

  if (asTask && sourceName && taskAwareSource) {
    const created = await dispatch(reqCtx, () =>
      taskAwareSource.startToolAsTask(localName, (args ?? {}) as Record<string, unknown>, {
        ownerContext: ownerContextFor(wsId, requestCtx, sourceName),
      }),
    );
    return modernCreateTaskResult(sourceName, created.task);
  }

  // ── Inline path ────────────────────────────────────────────────────────────
  //
  // Dispatch via the resolved source directly (the orchestrator already looked
  // it up and returned it). `ToolSource.execute` takes the bare (post-`__`)
  // tool name, mirroring `ToolRegistry.execute`'s contract. Preserve
  // `structuredContent` — dropping it silently violated `CallToolResult must be
  // returned as-is`. `_meta` propagation is a no-op today because the engine's
  // ToolResult shape doesn't carry `_meta`.
  const result = await dispatch(reqCtx, () =>
    source.execute(localName, (args ?? {}) as Record<string, unknown>, undefined, {
      ...(ask.caller ? { caller: ask.caller } : {}),
    }),
  );
  return toToolCallAnswer(result, source.name, runtime, { kind: "workspace", wsId });
}

/**
 * The gates a workspace tool call passes before it runs: the operator's
 * permission policy, then the access decision (a kernel tool's stated
 * requirement; a connector's `lifecycle` handlers and `adminTools`) against
 * the workspace this URL is bound to and the request's identity.
 */
async function connectorGateDenial(
  runtime: Runtime,
  wsId: string,
  requestCtx: McpRequestContext,
  sourceName: string,
  localName: string,
  args: Record<string, unknown> | undefined,
  appSource: string | undefined,
): Promise<ToolResult | null> {
  const denied = await assertToolAllowed(
    runtime.getPermissionStore(),
    { scope: "workspace", wsId },
    sourceName,
    localName,
  );
  if (denied) return denied;
  const call = {
    input: (args ?? {}) as Record<string, unknown>,
    caller: appSource ? "app" : "mcp",
  } as const;
  return runtime.toolCallDenial(wsId, requestCtx.identity, sourceName, localName, call);
}

/**
 * Read a task-aware source's `taskSupport` for one tool. Inspects the cached
 * tool definition (MCP-backed sources only); returns undefined when the source
 * is non-task-aware (never supports tasks) or the tool is unknown.
 */
async function resolveTaskSupport(
  taskAwareSource: TaskAwareSourceHandle | null,
  innerToolName: string,
): Promise<"optional" | "required" | "forbidden" | undefined> {
  if (!taskAwareSource) return undefined;
  const tools = await taskAwareSource.tools();
  const tool = tools.find((t) => t.name === innerToolName);
  return tool?.execution?.taskSupport;
}

/**
 * The owner stamped on a task `/mcp` starts: the workspace, the identity, and
 * the source it runs on (`originApp`), so a task request scoped to any other
 * source cannot reach it.
 */
function ownerContextFor(
  wsId: string,
  requestCtx: McpRequestContext,
  sourceName: string,
): TaskOwnerContext {
  return {
    workspaceId: wsId,
    ...(requestCtx.identity?.id ? { identityId: requestCtx.identity.id } : {}),
    originApp: sourceName,
  };
}

/**
 * The `_meta` key naming the one source a request is for. A `resources/read`,
 * `resources/list` or `resources/templates/list` resolves in that source, a
 * `tasks/get` or `tasks/cancel` is answered only for a task it ran, and a
 * `tools/call` is an app's call, held to the MCP Apps app scope
 * (`assertAppMayCall`). The iframe bridge sets it to the app's own server
 * (`web/src/bridge/bridge.ts`, pinned equal by
 * `test/unit/tools/server-notifications.test.ts`); an MCP client that omits it
 * gets the workspace-wide read or listing, and any task it started.
 */
export const RESOURCE_SOURCE_META_KEY = "ai.nimblebrain/source";

/**
 * Hold an app's `tools/call` to the scope the MCP Apps spec gives a view: a tool
 * of its own server, and only one whose `ui.visibility` includes `"app"`.
 *
 * The bridge names the calling view's server under
 * {@link RESOURCE_SOURCE_META_KEY}. The key narrows what any caller can reach,
 * so it is checked whoever sends it; it widens reach to app-only tools only for
 * a first-party caller (`isAppCall`), and every other call is also held to
 * `assertAgentMayCall`. A name that
 * matches no listed tool is refused too: its visibility cannot be read, and
 * routing would still reach a source whose listing failed (it reconnects on
 * demand), so letting it through would skip the check rather than the call.
 *
 * Returns the connector gate's refusal when a tool is unlisted because the
 * caller is not admitted to it (a `lifecycle` handler, or `adminTools`), so an
 * app's call is refused with the same `host_only_tool` or
 * `workspace_admin_required` every other door returns.
 */
async function assertAppMayCall(
  name: string,
  args: Record<string, unknown>,
  appSource: string,
  runtime: Runtime,
  wsId: string,
  identityId: string,
): Promise<CallToolResult | undefined> {
  if (!name.startsWith(`${appSource}__`)) {
    throw mcpError(
      ProtocolErrorCode.InvalidParams,
      `Tool calls from the "${appSource}" app are scoped to that server; "${name}" names another.`,
      { reason: "outside_app_scope", source: appSource, toolName: name },
    );
  }
  const tools = await runtime.listToolsForWorkspace(wsId, identityId);
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    const denied = await runtime.toolCallDenial(
      wsId,
      { id: identityId },
      appSource,
      name.slice(appSource.length + 2),
      { input: args, caller: "app" },
    );
    if (denied) return toCallToolResult(denied);
  }
  if (!tool || !isAppCallable(tool)) {
    throw mcpError(
      ProtocolErrorCode.InvalidParams,
      tool
        ? `Tool "${name}" is not callable from an app: its visibility does not include "app".`
        : `Tool "${name}" is not callable from an app: it is not listed, so its visibility is unknown.`,
      { reason: "not_app_callable", toolName: name },
    );
  }
}

/**
 * Whether a `tools/call` is an app's: it names a source (the iframe bridge
 * names the calling view's server on every call) and the caller's credential
 * is first-party.
 *
 * The grant is what the host can verify. A `resource` token was minted by the
 * authorization server for an external MCP client, and the client it was
 * issued to is signed into it (ADR-0038), so such a caller is never a view,
 * whatever `_meta` it sends. A first-party credential is the operator's own
 * client: the web shell, whose bridge makes every view's call, or an operator
 * app. The source key cannot tell those apart, so under a first-party
 * credential it is trusted as the caller states it.
 *
 * App-only keeps a tool from the agent, not from the person's own credential.
 * A provider that is not an authorization server (`oidc`, `dev`) issues no
 * credential to an external client. An `oidc` token must name this instance's
 * own client in `aud`, so every credential it accepts is the shell's session,
 * and a caller presenting one could drive the view itself; no proof the shell
 * minted would tell the two apart, because the shell's credential is what
 * would fetch it. `dev` checks no credential at all: every request is the
 * developer with a first-party grant, so any caller that reaches it can name a
 * source and pass this check. Where external clients do get
 * credentials, the client each was issued to decides its grant (ADR-0038).
 */
function isAppCall(appSource: string | undefined, requestCtx: McpRequestContext): boolean {
  return appSource !== undefined && requestCtx.grant === "first_party";
}

/**
 * Hold an agent's `tools/call` to the tools an agent may call: those whose
 * `ui.visibility` includes `"model"` (MCP Apps). The engine refuses the same
 * tools at the chat door; this is the `/mcp` door's half.
 *
 * Visibility is read from the routed source's own listing, not the workspace
 * listing, so a connector's role gate still answers with its own refusal. A
 * tool the listing does not name is refused, as `assertAppMayCall` does: its
 * visibility cannot be read. So is a call while the source cannot list its
 * tools (it is not connected), with a message that says to retry.
 */
async function assertAgentMayCall(
  source: ToolSource,
  innerToolName: string,
  name: string,
): Promise<void> {
  let tools: Awaited<ReturnType<ToolSource["tools"]>>;
  try {
    tools = await source.tools();
  } catch {
    throw mcpError(
      ProtocolErrorCode.InternalError,
      `Tool "${name}" is unavailable: its server is not connected, so its visibility cannot be read. Retry shortly.`,
      { reason: "source_unavailable", toolName: name },
    );
  }
  const tool = tools.find((t) => t.name === innerToolName);
  if (!isAgentCallable(tool)) {
    throw mcpError(
      ProtocolErrorCode.InvalidParams,
      tool
        ? `Tool "${name}" is not callable by an agent: its visibility does not include "model". Only its app's view calls it.`
        : `Tool "${name}" is not callable by an agent: it is not listed, so its visibility is unknown.`,
      { reason: "not_agent_callable", toolName: name },
    );
  }
}

/** The source a resource or task request is scoped to, or undefined for none. */
/** The longest client name kept: it is shown in lists, and it is the client's own string. */
export const MAX_CLIENT_NAME_CHARS = 80;

/**
 * The name the client gave itself on this request
 * (`_meta["io.modelcontextprotocol/clientInfo"].name`), trimmed and capped, or
 * undefined. Self-declared: attribution only, never authority.
 */
export function clientNameOf(meta: Record<string, unknown> | undefined): string | undefined {
  const info = meta?.[CLIENT_INFO_META_KEY];
  const name = info && typeof info === "object" ? (info as { name?: unknown }).name : undefined;
  if (typeof name !== "string") return undefined;
  const printable = [...name].filter((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f;
  });
  const trimmed = printable.join("").trim().slice(0, MAX_CLIENT_NAME_CHARS);
  return trimmed.length > 0 ? trimmed : undefined;
}

function outsideClientName(appCall: boolean, clientName?: string): string | undefined {
  return appCall ? undefined : clientName;
}

function scopedSourceName(meta: Record<string, unknown> | undefined): string | undefined {
  const name = meta?.[RESOURCE_SOURCE_META_KEY];
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

/**
 * The scope of a task request: the source it names, in the request's
 * workspace. A source name names a server only within one workspace.
 * Undefined when the request names no source.
 */
function taskScope(meta: Record<string, unknown> | undefined, wsId: string): TaskScope | undefined {
  const source = scopedSourceName(meta);
  return source === undefined ? undefined : { source, workspaceId: wsId };
}

/** A listing's params: the cursor when the caller sent one, and nothing else. */
function cursorParams(cursor: unknown): { cursor: string } | undefined {
  return typeof cursor === "string" ? { cursor } : undefined;
}

/**
 * Run one resource request — a read or a listing — against the one source a
 * scoped request names (`scopedSource`). Reads and listings share this resolver
 * so the source a listing shows is exactly the source a read reaches. Returns
 * the source's result as it answered, pagination included.
 *
 * `absent` when there is no such source, it is not MCP-backed, or the request
 * fails (a server that serves no resources answers `Method not found`). A
 * missing source and a failing one answer the same: the caller learns nothing
 * about what exists outside its reach.
 */
async function fromOneSource<T>(
  runtime: Runtime | null | undefined,
  requestCtx: McpRequestContext,
  sourceName: string,
  absent: T,
  run: (client: NonNullable<ReturnType<McpSource["getClient"]>>) => Promise<T>,
): Promise<T> {
  if (!runtime || !requestCtx.identity?.id) return absent;
  try {
    const scoped = await scopedSource(
      runtime,
      requestCtx.identity,
      requestCtx.workspaceId,
      sourceName,
    );
    const client = mcpClientOf(scoped?.source);
    if (!scoped || !client) return absent;
    return scoped.reqCtx
      ? await runWithRequestContext(scoped.reqCtx, () => run(client))
      : await run(client);
  } catch {
    return absent;
  }
}

/**
 * The one source a scoped request names, by the door its name takes: a kernel
 * identity source (run under the caller's identity context); a `my_` name, the
 * caller's own personal connector granted to this workspace, reached over its
 * own connection (`resolveGrantedPersonalConnector`, the tool router's lookup
 * and grant check); otherwise that name in the request's workspace. A `my_`
 * name never resolves in the workspace registry, and a bare name never reaches
 * a personal connector.
 */
async function scopedSource(
  runtime: Runtime,
  identity: UserIdentity,
  wsId: string,
  sourceName: string,
): Promise<{ source: ToolSource | undefined; reqCtx?: RequestContext } | undefined> {
  if (IDENTITY_SOURCES.has(sourceName)) {
    return {
      source: runtime.getIdentitySource(sourceName),
      reqCtx: { identity, workspaceId: wsId },
    };
  }
  if (isPersonalConnectorName(sourceName)) {
    const source = await resolveGrantedPersonalConnector({
      identityId: identity.id,
      sourceName,
      workspaceId: wsId,
      runtime,
    });
    return { source };
  }
  const wsRegistry = await runtime.ensureWorkspaceRegistry(wsId);
  return { source: wsRegistry.getSources().find((src) => src.name === sourceName) };
}

/**
 * A scoped `resources/read`: `uri` from the one source `fromOneSource` resolves
 * for `sourceName`, and nowhere else. A missing source and a resource that
 * source cannot resolve both answer `RESOURCE_NOT_FOUND_CODE`, so a probe
 * learns nothing about what exists.
 */
/** A `files://` read at the door: the body through `resolve`, or not found. */
async function readFileAtDoor(
  runtime: Runtime,
  uri: string,
  scope: { workspaceId: string; ownerId: string },
): Promise<ReadResourceResult> {
  const read = await readFileResource(runtime, uri, scope);
  if (typeof read === "string") {
    throw mcpError(RESOURCE_NOT_FOUND_CODE, `Resource not found: ${uri}`, { uri });
  }
  const entry = buildResourceEnvelopeEntry(uri, read);
  return { contents: [entry as ReadResourceResult["contents"][number]] };
}

async function readFromOneSource(
  runtime: Runtime,
  requestCtx: McpRequestContext,
  sourceName: string,
  uri: string,
): Promise<ReadResourceResult> {
  const result = await fromOneSource<ReadResourceResult | null>(
    runtime,
    requestCtx,
    sourceName,
    null,
    (client) => client.readResource({ uri }),
  );
  if (result?.contents && result.contents.length > 0) return result;
  throw mcpError(RESOURCE_NOT_FOUND_CODE, `Resource not found: ${uri}`, { uri });
}

/**
 * The live MCP client behind a source, or null. The same test
 * `collectSourceResources` and `tryReadResource` apply, so a source is listable
 * here exactly when its resources are readable.
 */
function mcpClientOf(src: unknown): ReturnType<McpSource["getClient"]> | null {
  if (!(src instanceof McpSource)) return null;
  return src.getClient() ?? null;
}

/**
 * Append one MCP source's resources to `out`. Non-MCP and clientless sources are
 * skipped; per-source errors are swallowed so one bad source doesn't kill the
 * listing. A host document source is skipped too: it holds a document the
 * shell mounts, not a resource of the workspace, so a listing that names no
 * source leaves it out.
 */
async function collectSourceResources(src: unknown, out: Resource[]): Promise<void> {
  if (!(src instanceof McpSource)) return;
  if (isHostDocumentSource(src.name)) return;
  const client = src.getClient();
  if (!client) return;
  try {
    const result = await client.listResources();
    for (const r of result.resources) {
      out.push(r as Resource);
    }
  } catch {
    // Source didn't implement resources/list, or transport hiccup — swallow so
    // one bad source doesn't kill the listing.
  }
}

/**
 * Read `uri` from one source if it's an MCP source with a live client, running
 * the read through `run` (identity context for identity sources, pass-through
 * for workspace sources). Returns the result only when it carries contents;
 * null otherwise, including on error.
 */
async function tryReadResource(
  src: unknown,
  uri: string,
  run: (read: () => Promise<ReadResourceResult>) => Promise<ReadResourceResult>,
): Promise<ReadResourceResult | null> {
  if (!(src instanceof McpSource)) return null;
  const client = src.getClient();
  if (!client) return null;
  try {
    const result = await run(() => client.readResource({ uri }));
    if (result.contents && result.contents.length > 0) return result;
  } catch {
    // Not this source, or not found here — the caller tries the next source and
    // ultimately the workspace sweep.
  }
  return null;
}

/**
 * Try the caller's kernel identity sources (files, conversations, tasks)
 * for `uri`, each within the identity request context. Returns the first result
 * that carries contents, or null.
 */
async function readResourceFromIdentitySources(
  runtime: Runtime,
  uri: string,
  identityReqCtx: RequestContext,
): Promise<ReadResourceResult | null> {
  for (const sourceName of IDENTITY_SOURCES) {
    const src = runtime.getIdentitySource(sourceName);
    const result = await tryReadResource(src, uri, (read) =>
      runWithRequestContext(identityReqCtx, read),
    );
    if (result) return result;
  }
  return null;
}

/**
 * Sweep the request's workspace's MCP sources for `uri` — never a sweep across
 * every workspace the identity belongs to. Returns the first result that carries contents, or null.
 */
async function readResourceFromWorkspace(
  runtime: Runtime,
  uri: string,
  wsId: string,
): Promise<ReadResourceResult | null> {
  let wsRegistry: ToolRegistry | undefined;
  try {
    wsRegistry = await runtime.ensureWorkspaceRegistry(wsId);
  } catch {
    wsRegistry = undefined;
  }
  for (const src of wsRegistry?.getSources() ?? []) {
    const result = await tryReadResource(src, uri, (read) => read());
    if (result) return result;
  }
  return null;
}

/** Cap on a client-supplied string written to a log line. */
const MAX_LOGGED_FIELD_CHARS = 200;

/**
 * A client-supplied value as a log field: length-capped and JSON-quoted, so a
 * newline, a quote, or a `key=value` inside it cannot forge another field or line.
 */
function fmtClientField(value: string): string {
  return JSON.stringify(value.slice(0, MAX_LOGGED_FIELD_CHARS));
}

/**
 * One line per `/mcp` `tools/call`, refused or not, so "does any client call
 * X" has an answer in the logs: the tool's name and who asked, never
 * arguments or results. The name and the app source are the client's strings,
 * so each is quoted and capped like any other client-supplied field.
 */
function logToolCall(
  name: string,
  appSource: string | undefined,
  requestCtx: McpRequestContext,
  wsId: string,
  identityId: string,
): void {
  const caller = isAppCall(appSource, requestCtx)
    ? `app:${fmtClientField(appSource ?? "")}`
    : "agent";
  log.info(
    `[mcp] tools/call tool=${fmtClientField(name)} caller=${caller} grant=${requestCtx.grant} ws=${wsId} identity=${identityId}`,
  );
}
