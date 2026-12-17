/**
 * The datasets server: one MCP server serving every tool of the datasets contract. Each
 * `tools/call` is decided in one order, under the host context it carries
 * (`params._meta["ai.nimblebrain/context"]`, `contracts/host-context/CONTEXT.md`):
 *
 *   1. a tool the contract does not name is `unknown_tool`;
 *   2. a private tool called by anyone but the host is `forbidden` (before input and scope);
 *   3. arguments that fail the tool's input schema are `invalid_input`;
 *   4. a call missing what its tool is walled to, or the context's `now`, is `scope_missing`
 *      (`delete_workspace`: a workspace; every other tool: a workspace and an owner);
 *   5. the tool runs, walled to that scope.
 *
 * The server speaks only stdio, so the host that started it holds its pipe and every context it
 * reads is the host's word.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import {
  type CallContext,
  contractSchema,
  readHostContext,
  refuseUnlessAllowed,
  refuseUnmetVersion,
  ToolCallError,
  type ToolErrorResult,
  toolAnnotations,
  toolError,
  toolVisibility,
} from "../../server-sdk/src/index.ts";
import {
  CONTRACT,
  checkInput,
  DESCRIPTIONS,
  type Input,
  isTool,
  type Output,
  outputError,
  type Tool,
} from "./contract.ts";
import type { Caller } from "./held.ts";
import { beginLoad, completeLoad, deleteWorkspace, describe, type Env, query } from "./tools.ts";

export const SERVER_NAME = "datasets";

type Handlers = {
  [T in Tool]: (
    env: Env,
    caller: Caller,
    input: Input<T>,
    signal?: AbortSignal,
  ) => Output<T> | Promise<Output<T>>;
};

const HANDLERS: Handlers = {
  describe,
  query,
  begin_load: beginLoad,
  complete_load: completeLoad,
  delete_workspace: deleteWorkspace,
};

/** What a caller is told of a failure the contract has no code for; the detail goes to stderr. */
const INTERNAL_ERROR = "the datasets server failed; its log has the detail";

/** The scope a tool is walled to, or what the call is missing of it. */
function scopeOf(tool: Tool, ctx: CallContext): Caller | { missing: string } {
  if (!ctx.workspaceId) return { missing: "workspace" };
  if (tool !== "delete_workspace" && !ctx.ownerId) return { missing: "owner" };
  // The schema's pattern admits a month 13.
  if (ctx.now === undefined || Number.isNaN(Date.parse(ctx.now))) return { missing: "now" };
  return { workspaceId: ctx.workspaceId, ownerId: ctx.ownerId ?? "" };
}

async function run<T extends Tool>(
  env: Env,
  tool: T,
  args: unknown,
  ctx: CallContext,
  signal?: AbortSignal,
) {
  const forbidden = refuseUnlessAllowed(CONTRACT, tool, ctx);
  if (forbidden) return forbidden;
  const checked = checkInput(tool, args);
  if ("error" in checked) return toolError("invalid_input", `"${tool}": ${checked.error}`);
  const scope = scopeOf(tool, ctx);
  if ("missing" in scope) {
    return toolError("scope_missing", `the call carries no ${scope.missing} in its host context`);
  }
  const result = await HANDLERS[tool](env, scope, checked.input, signal);
  const problem = outputError(tool, result);
  if (problem) throw new Error(`the answer fails its schema: ${problem}`);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

/** One `tools/call`, decided as above, for a context already read. */
export async function callTool(
  env: Env,
  tool: string,
  args: unknown,
  ctx: CallContext,
  signal?: AbortSignal,
): Promise<Exclude<Awaited<ReturnType<typeof run>>, null> | ToolErrorResult> {
  if (!isTool(tool)) return toolError("unknown_tool", `Unknown tool "${tool}"`);
  try {
    return await run(env, tool, args, ctx, signal);
  } catch (err) {
    if (err instanceof ToolCallError) return toolError(err.code, err.message);
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`nb-datasets: ${tool} failed: ${detail}\n`);
    if (toolVisibility(CONTRACT, tool) === "private") {
      return toolError("internal_error", INTERNAL_ERROR);
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, INTERNAL_ERROR);
  }
}

export function buildServer(env: Env): Server {
  const server = new Server(
    { name: SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} }, instructions: guide() },
  );

  server.setRequestHandler("tools/list", async () => ({
    tools: (Object.keys(CONTRACT.tools) as Tool[]).map((name) => {
      const annotations = toolAnnotations(CONTRACT, name);
      return {
        name,
        description: DESCRIPTIONS[name],
        inputSchema: contractSchema(CONTRACT, name, "input") as { type: "object" },
        outputSchema: contractSchema(CONTRACT, name, "output") as { type: "object" },
        ...(annotations ? { annotations } : {}),
      };
    }),
  }));

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const context = readHostContext(request.params._meta) ?? {};
    const refusal = refuseUnmetVersion(CONTRACT, context);
    if (refusal) throw new ProtocolError(refusal.code, refusal.message, refusal.data);
    const { name, arguments: args = {} } = request.params;
    return callTool(env, name, args, context, ctx.mcpReq.signal);
  });

  return server;
}

/**
 * The plugin's guide, `skills/datasets/SKILL.md` without its frontmatter, served as the server's
 * instructions so an MCP client that loads no skills learns the same use of the tools.
 */
function guide(): string {
  const text = readFileSync(join(import.meta.dir, "../skills/datasets/SKILL.md"), "utf-8");
  return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}
