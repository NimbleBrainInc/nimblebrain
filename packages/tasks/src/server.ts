/**
 * The tasks server: one MCP server serving every tool of the tasks contract,
 * its screen and the change hint. Each `tools/call` is decided in one order,
 * under the host context it carries (`params._meta["ai.nimblebrain/context"]`,
 * `contracts/host-context/CONTEXT.md`):
 *
 *   1. a tool the contract does not name is `unknown_tool`;
 *   2. a private tool called by anyone but the host is `forbidden` (before input and scope);
 *   3. a public tool marked `unattended: "refused"` on a call with `unattended: true` is
 *      `unattended_refused`;
 *   4. arguments that fail the tool's input schema are `invalid_input`;
 *   5. a call missing what its tool is walled to, or the context's `now`, is
 *      `scope_missing` (public tools and `offer_event`: a workspace and an
 *      owner; the other private tools: a workspace; every tool: `now`, the instant the call
 *      is judged at);
 *   6. the tool runs, walled to that scope, as one store transaction.
 *
 * Retention is the one decision outside any call (CONTRACT.md §6): {@link startRetention}
 * runs it on this process's own timer and clock.
 *
 * Every request reaching the server came through an authenticated host transport
 * (`main.ts`), so its host context is the host's word.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import {
  CONTRACT,
  checkInput,
  DESCRIPTIONS,
  type Input,
  isTool,
  sharedSchemaError,
  type Tool,
} from "./contract.ts";
import { beginRun, due, endRun, offerEvent, retain, workspaceCounts } from "./flow.ts";
import * as pub from "./public.ts";
import { stats, upcoming } from "./reads.ts";
import { isPathSegment, type Store, type Tx } from "./store.ts";

export const SERVER_NAME = "tasks";
export const PANEL_URI = "ui://tasks/panel";
export const CARD_URI = "ui://tasks/card";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
/** The change hint's URI for a workspace (CONTRACT.md §5.1). */
export const HINT_PREFIX = "tasks://due/";
export const hintUri = (workspaceId: string) => `${HINT_PREFIX}${workspaceId}`;

/** This server's host metadata: the panel's place in a host's shell, answered on the handshake. */
export const HOST_META = {
  hostVersion: "1.0",
  placements: [
    {
      slot: "sidebar",
      resourceUri: PANEL_URI,
      route: "@nimblebraininc/tasks",
      label: "Scheduled",
      icon: "clock",
      priority: 3,
    },
  ],
} as const;

const SCREEN_PLACEHOLDER =
  '<!doctype html><html><head><meta charset="utf-8"><title>Scheduled</title></head>' +
  "<body><p>The tasks screen is not built. Run: cd packages/tasks/ui &amp;&amp; bun install &amp;&amp; bun run build</p></body></html>";

/** The card is the panel's bundle marked as the card; the app reads the mark to pick its view. */
export function cardHtml(panelHtml: string): string {
  const mark = '<meta name="nb-tasks-view" content="card">';
  return panelHtml.includes("<head>")
    ? panelHtml.replace("<head>", `<head>${mark}`)
    : `${mark}${panelHtml}`;
}

/** The default retention of ended runs' data: 180 days. */
export const DEFAULT_RETENTION_MS = 180 * 86_400_000;

export interface ServerOptions {
  store: Store;
  /** The built screen's HTML file; a placeholder page when absent. */
  screenPath?: string;
}

/** How often retention runs, on this process's own clock. */
export const RETENTION_INTERVAL_MS = 60 * 60_000;

/**
 * Run retention (CONTRACT.md §6) over every workspace the store holds, now and every
 * `intervalMs`, on this process's own clock: a decision outside any call, so no host `now`
 * decides it. Returns a stop. A workspace that fails is logged and left to the next pass.
 */
export function startRetention(
  store: Store,
  retentionMs: number,
  intervalMs = RETENTION_INTERVAL_MS,
  clock: () => number = Date.now,
): () => void {
  const pass = () => {
    const now = clock();
    for (const workspaceId of store.workspaceIds()) {
      try {
        store.mutate(workspaceId, (tx) => retain(tx, now, retentionMs));
      } catch (err) {
        logInternal(`retention of ${workspaceId}`, err);
      }
    }
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

type Args = Record<string, unknown>;
/** A tool's handler, taking the input its schema checked, typed as the document states it. */
type Handler<T extends Tool> = (tx: Tx, caller: pub.Caller, input: Input<T>) => unknown;
type Handlers = { [T in Tool]?: Handler<T> };

const PUBLIC: Handlers = {
  create: pub.create,
  update: pub.update,
  delete: pub.remove,
  list: pub.list,
  status: pub.status,
  run: pub.run,
  run_result: pub.runResult,
  runs: pub.runs,
  cancel: pub.cancel,
  upcoming,
  stats,
  run_batch: pub.runBatch,
  batch: pub.batch,
  batches: pub.batches,
  batch_control: pub.batchControl,
};

const PRIVATE: Handlers = {
  due: (tx, caller, args) => due(tx, caller.now, args),
  begin_run: (tx, caller, args) => beginRun(tx, caller.now, args),
  end_run: (tx, _caller, args) => endRun(tx, args),
  offer_event: (tx, caller, args) => offerEvent(tx, caller, args),
};

/** What a caller is told about a failure the contract has no code for; the detail goes to stderr. */
const INTERNAL_ERROR = "the tasks server failed; its log has the detail";

function logInternal(what: string, err: unknown): void {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`nb-tasks: ${what} failed: ${detail}\n`);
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

/** Whether the document annotates the tool read-only, so it runs in a read transaction. */
function isReadOnly(tool: string): boolean {
  return toolAnnotations(CONTRACT, tool)?.readOnlyHint === true;
}

type Missing = "workspace" | "owner" | "now";

/**
 * The context's `now` as one instant, at millisecond precision, or undefined when it has none
 * or names no real date (the schema's pattern admits a month 13).
 */
function instantOf(now: string | undefined): string | undefined {
  if (now === undefined) return undefined;
  const ms = Date.parse(now);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** The scope a tool is walled to and the instant it is judged at, or what is missing. */
function scopeOf(tool: string, ctx: CallContext): pub.Caller | { missing: Missing } {
  if (!ctx.workspaceId || !isPathSegment(ctx.workspaceId)) return { missing: "workspace" };
  const needsOwner = toolVisibility(CONTRACT, tool) === "public" || tool === "offer_event";
  if (needsOwner && !ctx.ownerId) return { missing: "owner" };
  const now = instantOf(ctx.now);
  if (now === undefined) return { missing: "now" };
  return { workspaceId: ctx.workspaceId, ownerId: ctx.ownerId ?? "", now };
}

/** The call's input once steps 2 to 4 pass, typed as its schema states it, or the refusal. */
function admitted<T extends Tool>(
  tool: T,
  args: Args,
  ctx: CallContext,
): { input: Input<T> } | { refused: ToolErrorResult } {
  const visibility = toolVisibility(CONTRACT, tool);
  const forbidden = refuseUnlessAllowed(CONTRACT, tool, ctx);
  if (forbidden) return { refused: forbidden };
  if (
    visibility === "public" &&
    ctx.unattended === true &&
    CONTRACT.tools[tool]?.unattended === "refused"
  ) {
    return {
      refused: toolError(
        "unattended_refused",
        `Not available in an unattended run: "${tool}" authors, starts or stops work.`,
      ),
    };
  }
  const checked = checkInput(tool, args);
  if ("error" in checked) {
    return {
      refused: toolError(
        "invalid_input",
        visibility === "public"
          ? `Invalid arguments for "${tool}": ${checked.error}`
          : checked.error,
      ),
    };
  }
  return checked;
}

function scopeMissing(tool: string, missing: Missing): ToolErrorResult {
  if (toolVisibility(CONTRACT, tool) === "private") {
    return toolError(
      "scope_missing",
      missing === "now"
        ? "the call carries no now in its host context"
        : `the call carries no ${missing} in its scope`,
    );
  }
  if (missing === "now") {
    return toolError(
      "scope_missing",
      `[tasks] no now in the host context: every call is judged at the host's instant.`,
    );
  }
  const what = missing === "workspace" ? "workspace" : "authenticated identity";
  return toolError(
    "scope_missing",
    `[tasks] no ${what} in scope: tasks are read and written only within one workspace, for one owner.`,
  );
}

/** Run a private tool's handler, holding its answer to its closed output schema. */
function runPrivate<T extends Tool>(
  opts: Pick<ServerOptions, "store">,
  tool: T,
  caller: pub.Caller,
  input: Input<T>,
) {
  if (tool === "delete_workspace") {
    const removed = opts.store.read(caller.workspaceId, (ws) => workspaceCounts(ws));
    opts.store.removeWorkspace(caller.workspaceId);
    return { removed };
  }
  const handler = PRIVATE[tool];
  if (!handler) throw new Error(`no handler for "${tool}"`);
  const result = opts.store.mutate(caller.workspaceId, (tx) => handler(tx, caller, input)) as Args;
  const problem = sharedSchemaError(`${tool}_output`, result);
  if (problem) throw new Error(`${tool} answer fails its schema: ${problem}`);
  return result;
}

function runPublic<T extends Tool>(store: Store, tool: T, caller: pub.Caller, input: Input<T>) {
  const handler = PUBLIC[tool];
  if (!handler) throw new Error(`no handler for "${tool}"`);
  const fn = (tx: Tx) => handler(tx, caller, input);
  return (
    isReadOnly(tool) ? store.view(caller.workspaceId, fn) : store.mutate(caller.workspaceId, fn)
  ) as Args;
}

/**
 * One `tools/call` decided as the server decides it (steps 1 to 7 above), for a context
 * already read. Exported so tests drive the contract in process.
 */
export async function callTool(
  opts: ServerOptions,
  tool: string,
  args: Args,
  ctx: CallContext,
): Promise<ReturnType<typeof success> | ToolErrorResult> {
  if (!isTool(tool)) return toolError("unknown_tool", `Unknown tool "${tool}"`);
  const checked = admitted(tool, args, ctx);
  if ("refused" in checked) return checked.refused;
  const { input } = checked;
  const scope = scopeOf(tool, ctx);
  if ("missing" in scope) return scopeMissing(tool, scope.missing);
  const visibility = toolVisibility(CONTRACT, tool);
  try {
    return visibility === "private"
      ? success(runPrivate(opts, tool, scope, input), false)
      : success(runPublic(opts.store, tool, scope, input), true);
  } catch (err) {
    if (err instanceof ToolCallError) return toolError(err.code, err.message);
    logInternal(tool, err);
    if (visibility === "private") return toolError("internal_error", INTERNAL_ERROR);
    throw new ProtocolError(ProtocolErrorCode.InternalError, INTERNAL_ERROR);
  }
}

/**
 * Why a read of or subscription to `uri` is refused, or null. The change hint is the
 * host's alone, and only for the workspace in its context (CONTRACT.md §5.1).
 */
export function hintRefusal(uri: string, meta: unknown): ProtocolError | null {
  if (!uri.startsWith(HINT_PREFIX)) return null;
  const ctx = readHostContext(meta);
  if (ctx?.principal === "host" && ctx.workspaceId && uri === hintUri(ctx.workspaceId)) return null;
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `forbidden: ${uri} is readable only by the host, for the workspace in its context`,
    { code: "forbidden" },
  );
}

function readScreen(path: string | undefined): string {
  if (path && existsSync(path)) return readFileSync(path, "utf-8");
  return SCREEN_PLACEHOLDER;
}

function resourceContents(uri: string, screenPath: string | undefined) {
  if (uri === PANEL_URI || uri === CARD_URI) {
    let text: string;
    try {
      const panel = readScreen(screenPath);
      text = uri === CARD_URI ? cardHtml(panel) : panel;
    } catch (err) {
      logInternal("resources/read", err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, INTERNAL_ERROR);
    }
    return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text }] };
  }
  if (uri.startsWith(HINT_PREFIX)) {
    return { contents: [{ uri, mimeType: "application/json", text: "{}" }] };
  }
  throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found: ${uri}`, { uri });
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

/** A tasks server over `store`. `subscribed` collects the hint URIs a 2025-era client subscribed to. */
export function buildServer(opts: ServerOptions, subscribed: Set<string> = new Set()): Server {
  const instructions = authoringGuide();
  const server = new Server(
    { name: SERVER_NAME, version: "1.0.0" },
    {
      capabilities: { tools: {}, resources: { subscribe: true } },
      ...(instructions ? { instructions } : {}),
    },
  );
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
        // MCP Apps: a host that renders views shows the saved task as a card under
        // the call, fed its result. The model still reads the text result.
        ...(name === "create" ? { _meta: { ui: { resourceUri: CARD_URI } } } : {}),
      };
    }),
  }));

  server.setRequestHandler("tools/call", async (request) => {
    const context = readHostContext(request.params._meta) ?? {};
    refuseUnmetVersion(context);
    return callTool(opts, request.params.name, (request.params.arguments ?? {}) as Args, context);
  });

  server.setRequestHandler("resources/list", async () => ({
    resources: [
      { uri: PANEL_URI, name: "Scheduled", mimeType: MCP_APP_MIME_TYPE },
      { uri: CARD_URI, name: "Scheduled task", mimeType: MCP_APP_MIME_TYPE },
    ],
  }));

  server.setRequestHandler("resources/read", async (request) => {
    const refused = hintRefusal(request.params.uri, request.params._meta);
    if (refused) throw refused;
    return resourceContents(request.params.uri, opts.screenPath);
  });

  server.setRequestHandler("resources/subscribe", async (request) => {
    const refused = hintRefusal(request.params.uri, request.params._meta);
    if (refused) throw refused;
    subscribed.add(request.params.uri);
    return {};
  });

  server.setRequestHandler("resources/unsubscribe", async (request) => {
    subscribed.delete(request.params.uri);
    return {};
  });

  return server;
}

/**
 * The plugin's authoring guide (`skills/task-authoring/SKILL.md`, its body
 * without the frontmatter), served as the server's instructions so an MCP
 * client that loads no skills still learns which tools a job takes and in what
 * order. A host that loads the plugin's skills reads the same file. Empty when
 * the file is missing.
 */
function authoringGuide(): string {
  try {
    const text = readFileSync(join(import.meta.dir, "../skills/task-authoring/SKILL.md"), "utf-8");
    return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  } catch {
    return "";
  }
}
