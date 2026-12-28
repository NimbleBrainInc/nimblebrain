/** Calls on an in-process datasets plugin, loading files as the host does (CONTRACT.md §5). */

import { callTool } from "../../packages/datasets/src/server.ts";
import type { Env } from "../../packages/datasets/src/tools.ts";

const SCOPE = { workspaceId: "ws_a1a1a1a1a1a1a1a1", ownerId: "usr_test" };

/** A tool's answer, or its error body `{code, error}`. */
async function call(env: Env, principal: "host" | "person", tool: string, args: object) {
  const context = { ...SCOPE, principal, now: new Date().toISOString() };
  const result = await callTool(env, tool, args, context);
  return JSON.parse(result.content[0]?.text ?? "null");
}

export function datasetsCaller(env: Env) {
  const host = (tool: string, args: object) => call(env, "host", tool, args);
  return {
    host,
    person: (tool: string, args: object) => call(env, "person", tool, args),
    async load(id: string, text: string | Buffer, mimeType = "text/csv"): Promise<void> {
      const body = Buffer.from(text);
      const file = { id, filename: "export", mimeType, size: body.length };
      const begun = await host("begin_load", { file });
      await fetch(begun.url, { method: "PUT", body });
      await host("complete_load", { loadId: begun.loadId });
    },
  };
}
