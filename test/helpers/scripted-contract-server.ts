/**
 * A stdio MCP server that stands in for a contract's implementation and answers
 * from a script: `NB_SCRIPTED_ANSWERS` maps a tool to the `structuredContent` of
 * each call in turn (the last repeats). It lists those tools with no schemas and
 * checks nothing, as an implementation in any language might, so the host's own
 * checks are what a test sees.
 *
 *   bun --no-env-file scripted-contract-server.ts
 */

import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export const SCRIPTED_ANSWERS_ENV = "NB_SCRIPTED_ANSWERS";

/** The script: each tool's answers, in call order. */
export type ScriptedAnswers = Record<string, unknown[]>;

if (import.meta.main) {
  const script = JSON.parse(process.env[SCRIPTED_ANSWERS_ENV] ?? "{}") as ScriptedAnswers;
  const calls = new Map<string, number>();
  const server = new Server(
    { name: "scripted", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: Object.keys(script).map((name) => ({
      name,
      description: `Scripted ${name}.`,
      inputSchema: { type: "object" as const },
    })),
  }));
  server.setRequestHandler("tools/call", async (request) => {
    const tool = request.params.name;
    const answers = script[tool] ?? [];
    const n = calls.get(tool) ?? 0;
    calls.set(tool, n + 1);
    const structured = answers[Math.min(n, answers.length - 1)] as Record<string, unknown>;
    return {
      content: [{ type: "text", text: JSON.stringify(structured ?? {}) }],
      structuredContent: structured ?? {},
    };
  });
  await server.connect(new StdioServerTransport());
}
