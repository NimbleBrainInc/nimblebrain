/**
 * The conversations server: one MCP server serving every tool of the conversations
 * contract and its screen. Each `tools/call` is decided in one order, under the host
 * context it carries (`params._meta["ai.nimblebrain/context"]`,
 * `contracts/host-context/CONTEXT.md`):
 *
 *   1. a tool the contract does not name is `unknown_tool`;
 *   2. a private tool called by anyone but the host is `forbidden` (before input and scope);
 *   3. a tool marked unattended `refused` (`update`) on a call with `unattended: true` is
 *      `unattended_refused`;
 *   4. arguments that fail the tool's input schema are `invalid_input`;
 *   5. a call with no workspace, no owner or no `now` is `scope_missing`;
 *   6. the tool runs, walled to that scope, on the context's clock.
 *
 * Every request reaching the server came through an authenticated host transport
 * (`main.ts`), so its host context is the host's word.
 */

import { existsSync, readFileSync } from "node:fs";
import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import {
  type CallContext,
  contractSchema,
  contractVersionMet,
  declareHostMeta,
  readHostContext,
  refuseUnlessAllowed,
  ToolCallError,
  type ToolErrorResult,
  toolAnnotations,
  toolError,
  toolVisibility,
  VERSION_UNSUPPORTED,
} from "../../server-sdk/src/index.ts";
import { CONTRACT, checkInput, DESCRIPTIONS, type Input, isTool, type Tool } from "./contract.ts";
import {
  exportTool,
  getTool,
  listTool,
  notFound,
  searchTool,
  statsTool,
  updateTool,
} from "./public-tools.ts";
import { CorruptConversationError } from "./scan.ts";
import {
  CONVERSATION_ID_RE,
  ConversationExistsError,
  ConversationNotFoundError,
  type ConversationStore,
  isPathSegment,
  type Scope,
  SeqConflictError,
} from "./store.ts";

export const SERVER_NAME = "conversations";
export const SCREEN_URI = "ui://conversations/browser";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * This server's host metadata: the screen's place in a host's shell. It answers the
 * handshake (`initialize`, and `server/discover` on the 2026-07-28 revision) in the
 * result's `_meta`, so a host shows the screen from what the server itself declares.
 */
export const HOST_META = {
  hostVersion: "1.0",
  placements: [
    {
      slot: "sidebar",
      resourceUri: SCREEN_URI,
      route: "@nimblebraininc/conversations",
      label: "Conversations",
      icon: "message-square-text",
      priority: 1,
    },
  ],
} as const;

/** The page served when no built screen is installed beside the plugin. */
const SCREEN_PLACEHOLDER =
  '<!doctype html><html><head><meta charset="utf-8"><title>Conversations</title></head>' +
  "<body><p>The conversations screen is not built. Run: cd packages/conversations/ui &amp;&amp; bun install &amp;&amp; bun run build</p></body></html>";

export interface ServerOptions {
  store: ConversationStore;
  /** The built screen's HTML file; the placeholder page when absent. */
  screenPath?: string;
}

type Missing = { missing: "workspace" | "owner" | "now" };

/**
 * The scope a context names, when each half the tool needs is present and one path
 * segment, and the context states `now` (the clock rule: no call runs without it).
 * `delete_workspace` crosses owners, so it needs the workspace alone.
 */
function scopeOf(name: string, ctx: CallContext): Scope | Missing {
  if (!ctx.now) return { missing: "now" };
  if (!ctx.workspaceId || !isPathSegment(ctx.workspaceId)) return { missing: "workspace" };
  if (name === "delete_workspace") return { workspaceId: ctx.workspaceId, ownerId: "" };
  if (!ctx.ownerId || !isPathSegment(ctx.ownerId)) return { missing: "owner" };
  return { workspaceId: ctx.workspaceId, ownerId: ctx.ownerId };
}

function success(result: Record<string, unknown>, readable: boolean) {
  return {
    content: [
      {
        type: "text" as const,
        text: readable ? JSON.stringify(result, null, 2) : JSON.stringify(result),
      },
    ],
    structuredContent: result,
  };
}

/** The conversation a public call addresses: its `id`, else the one the call is made inside. */
function resolveId(id: unknown, ctx: CallContext): string {
  if (typeof id === "string" && id !== "current") return id;
  const current = ctx.conversationId;
  if (!current || !CONVERSATION_ID_RE.test(current)) {
    throw new ToolCallError(
      "no_current_conversation",
      `No conversation in scope. \`id\` may be omitted only inside a chat, where it defaults to the current conversation; from anywhere else, pass the id returned by conversations__list or conversations__search.`,
    );
  }
  return current;
}

type Args = Record<string, unknown>;
/** A call's context once its scope and clock are checked. */
type Checked = CallContext & { now: string };
/** A tool's handler, taking the input its schema checked, typed as the document states it. */
type Handler<T extends Tool> = (
  store: ConversationStore,
  scope: Scope,
  input: Input<T>,
  ctx: Checked,
) => Promise<unknown>;
type Handlers = { [T in Tool]?: Handler<T> };

const PUBLIC: Handlers = {
  list: (store, scope, input) => listTool(store, scope, input),
  get: (store, scope, input, ctx) =>
    getTool(store, scope, { ...input, id: resolveId(input.id, ctx) }),
  search: (store, scope, input) => searchTool(store, scope, input),
  update: (store, scope, input, ctx) =>
    updateTool(store, scope, { ...input, id: resolveId(input.id, ctx) }, ctx.now),
  stats: (store, scope, input, ctx) => statsTool(store, scope, input, ctx.now),
  export: (store, scope, input, ctx) =>
    exportTool(store, scope, { ...input, id: resolveId(input.id, ctx) }),
};

const EVENTS_PAGE = 1000;
/**
 * The most bytes of serialized events one `events` page carries. A page stops before the
 * event that would pass it, but always carries at least one when one remains, so a reader
 * paging by the last `seq` always progresses.
 */
export const EVENTS_PAGE_BYTES = 4 * 1024 * 1024;

/** The events after `after` (and through `through`), at most `limit`, under the byte bound. */
export function eventsPage<E extends { seq: number }>(
  all: readonly E[],
  after: number,
  through: number | undefined,
  limit: number,
  maxBytes = EVENTS_PAGE_BYTES,
): E[] {
  const page: E[] = [];
  let bytes = 0;
  for (const e of all) {
    if (e.seq <= after) continue;
    if ((through !== undefined && e.seq > through) || page.length >= limit) break;
    const size = Buffer.byteLength(JSON.stringify(e));
    if (page.length > 0 && bytes + size > maxBytes) break;
    page.push(e);
    bytes += size;
  }
  return page;
}

const PRIVATE: Handlers = {
  create: (store, scope, input, ctx) => store.create(scope, input, ctx.now),
  events: async (store, scope, input) => {
    const all = (await store.events(scope, input.id)) ?? [];
    const events = eventsPage(
      all,
      input.afterSeq ?? 0,
      input.throughSeq,
      input.limit ?? EVENTS_PAGE,
    );
    return { events, lastSeq: all.length };
  },
  append_events: async (store, scope, input) => ({
    lastSeq: await store.append(scope, input.id, input.events, input.expectedSeq),
  }),
  delete: async (store, scope, input) => ({ deleted: await store.remove(scope, input.id) }),
  delete_workspace: async (store, scope) => ({
    removed: { conversations: await store.removeWorkspace(scope.workspaceId) },
  }),
};

/**
 * What a caller is told about a failure the contract has no code for. The detail can name
 * the medium (a path, a file handle), which never crosses the contract (CONTRACT.md §8), so
 * it goes only to this server's log, on stderr.
 */
const INTERNAL_ERROR = "the conversations server failed; its log has the detail";

/** Log an unexpected failure's detail where only the operator reads it. */
function logInternal(tool: string, err: unknown): void {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`nb-conversations: ${tool} failed: ${detail}\n`);
}

/** A private tool's failure as its contract code. */
function privateFailure(tool: string, err: unknown): ToolErrorResult {
  if (err instanceof ToolCallError) return toolError(err.code, err.message);
  if (err instanceof ConversationNotFoundError) {
    return toolError("conversation_not_found", `no conversation ${err.message} in scope`);
  }
  if (err instanceof ConversationExistsError) return toolError("conversation_exists", err.message);
  if (err instanceof SeqConflictError) return toolError("seq_conflict", err.message);
  if (err instanceof CorruptConversationError) {
    return toolError(
      "conversation_corrupted",
      `the stored conversation cannot be read: ${err.message}`,
    );
  }
  logInternal(tool, err);
  return toolError("internal_error", INTERNAL_ERROR);
}

/**
 * A public tool's failure as its contract code. A failure the contract has no other code
 * for (storage that does not read) answers `internal_error` with a fixed message, never as
 * absence; its detail is logged.
 */
function publicFailure(tool: string, err: unknown, args: Args): ToolErrorResult {
  if (err instanceof ToolCallError) return toolError(err.code, err.message);
  if (err instanceof CorruptConversationError || err instanceof ConversationNotFoundError) {
    const id = typeof args.id === "string" ? args.id : "";
    return toolError("conversation_not_found", notFound(id).message);
  }
  logInternal(tool, err);
  return toolError("internal_error", INTERNAL_ERROR);
}

function scopeMissing(visibility: "public" | "private", missing: Missing["missing"]) {
  if (visibility === "private") {
    return toolError("scope_missing", `the call carries no ${missing} in its host context`);
  }
  if (missing === "now") {
    return toolError(
      "scope_missing",
      "[conversations] no now in the host context: every call is judged on the host's clock.",
    );
  }
  const what = missing === "workspace" ? "workspace" : "authenticated identity";
  return toolError(
    "scope_missing",
    `[conversations] no ${what} in scope: conversations are read and written only within one workspace, for one owner.`,
  );
}

/**
 * One `tools/call` decided as the server decides it (steps 1 to 5 above), for a context
 * already read. Exported so a host's tests can drive the contract in process.
 */
export async function callTool(
  store: ConversationStore,
  name: string,
  args: Args,
  ctx: CallContext,
): Promise<ReturnType<typeof success> | ToolErrorResult> {
  if (!isTool(name)) return toolError("unknown_tool", `Unknown tool "${name}"`);
  return callContractTool(store, name, args, ctx);
}

async function callContractTool<T extends Tool>(
  store: ConversationStore,
  name: T,
  args: Args,
  ctx: CallContext,
): Promise<ReturnType<typeof success> | ToolErrorResult> {
  const visibility = toolVisibility(CONTRACT, name) ?? "public";
  const refused = refuseUnlessAllowed(CONTRACT, name, ctx);
  if (refused) return refused;
  if (ctx.unattended === true && CONTRACT.tools[name]?.unattended === "refused") {
    return toolError(
      "unattended_refused",
      `"${name}" is not available in an unattended run: no person is present to make the change.`,
    );
  }
  const checked = checkInput(name, args);
  if ("error" in checked) {
    return toolError(
      "invalid_input",
      visibility === "public" ? `Invalid arguments for "${name}": ${checked.error}` : checked.error,
    );
  }
  const scope = scopeOf(name, ctx);
  if ("missing" in scope) return scopeMissing(visibility, scope.missing);
  const handler = (visibility === "public" ? PUBLIC : PRIVATE)[name];
  if (!handler) throw new Error(`no handler for contract tool "${name}"`);
  try {
    const result = (await handler(store, scope, checked.input, {
      ...ctx,
      now: ctx.now as string,
    })) as Record<string, unknown>;
    return success(result, visibility === "public");
  } catch (err) {
    return visibility === "private" ? privateFailure(name, err) : publicFailure(name, err, args);
  }
}

function readScreen(path: string | undefined): string {
  if (path && existsSync(path)) return readFileSync(path, "utf-8");
  return SCREEN_PLACEHOLDER;
}

/**
 * Refuse a call whose host context states a contract version this server does not meet
 * (another major, or a minor above its own), before any tool runs
 * (`contracts/host-context/CONTEXT.md` §8). Nothing is read or written.
 */
function refuseUnmetVersion(ctx: CallContext): void {
  if (contractVersionMet(CONTRACT.version, ctx)) return;
  throw new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `this server implements ${CONTRACT.contract} ${CONTRACT.version}, which does not meet ${ctx.contractVersion}`,
    { code: VERSION_UNSUPPORTED },
  );
}

/** A conversations server over `store`. One per connection; they share the store. */
export function buildServer(opts: ServerOptions): Server {
  const server = new Server(
    { name: SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  // The handshake answers as the SDK does, with this server's host metadata in `_meta`.
  declareHostMeta(server, HOST_META);

  server.setRequestHandler("tools/list", async () => ({
    tools: Object.keys(CONTRACT.tools).map((name) => {
      const annotations = toolAnnotations(CONTRACT, name);
      return {
        name,
        description: DESCRIPTIONS[name] ?? name,
        inputSchema: contractSchema(CONTRACT, name, "input") as { type: "object" },
        outputSchema: contractSchema(CONTRACT, name, "output") as { type: "object" },
        ...(annotations ? { annotations } : {}),
      };
    }),
  }));

  server.setRequestHandler("tools/call", async (request) => {
    const context = readHostContext(request.params._meta) ?? {};
    refuseUnmetVersion(context);
    const args = (request.params.arguments ?? {}) as Args;
    return callTool(opts.store, request.params.name, args, context);
  });

  server.setRequestHandler("resources/list", async () => ({
    resources: [{ uri: SCREEN_URI, name: "Conversations", mimeType: MCP_APP_MIME_TYPE }],
  }));

  server.setRequestHandler("resources/read", async (request) => {
    if (request.params.uri !== SCREEN_URI) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Resource not found: ${request.params.uri}`,
        { uri: request.params.uri },
      );
    }
    let text: string;
    try {
      text = readScreen(opts.screenPath);
    } catch (err) {
      logInternal("resources/read", err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, INTERNAL_ERROR);
    }
    return { contents: [{ uri: SCREEN_URI, mimeType: MCP_APP_MIME_TYPE, text }] };
  });

  return server;
}
