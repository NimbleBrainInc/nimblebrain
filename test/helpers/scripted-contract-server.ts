/**
 * A stdio MCP server that stands in for a contract's implementation and answers
 * from a script: `NB_SCRIPTED_ANSWERS` maps a tool to the `structuredContent` of
 * each call in turn (the last repeats). It lists those tools with no schemas and
 * checks nothing, as an implementation in any language might, so the host's own
 * checks are what a test sees.
 *
 * An answer of {@link HANG} never comes: the call waits until the host cancels it, and
 * the server writes `cancelled <tool>` to its stderr then. Every call writes
 * `call <tool> traceparent=<value or none>` to its stderr as it arrives.
 *
 *   bun --no-env-file scripted-contract-server.ts
 */

import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export const SCRIPTED_ANSWERS_ENV = "NB_SCRIPTED_ANSWERS";

/** A scripted answer that never comes: the call waits for the host's cancel. */
export const HANG = { $hang: true };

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
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const tool = request.params.name;
    const traceparent = (request.params._meta as { traceparent?: unknown } | undefined)
      ?.traceparent;
    process.stderr.write(`call ${tool} traceparent=${String(traceparent ?? "none")}\n`);
    const answers = script[tool] ?? [];
    const n = calls.get(tool) ?? 0;
    calls.set(tool, n + 1);
    const structured = answers[Math.min(n, answers.length - 1)] as Record<string, unknown>;
    if (structured && "$hang" in structured) {
      const { signal } = ctx.mcpReq;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      process.stderr.write(`cancelled ${tool}\n`);
      return { content: [] };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(structured ?? {}) }],
      structuredContent: structured ?? {},
    };
  });
  await server.connect(new StdioServerTransport());
}
