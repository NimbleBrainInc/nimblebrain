/**
 * A stand-in for Gemini's `models/{model}:streamGenerateContent` (`alt=sse`),
 * the API the AI SDK's Google provider calls, so a test drives a real Google
 * provider through its base URL with no network and no key.
 *
 * It answers like a minimal agent: holding no function response yet, it calls
 * the first function it is offered with `toolArgs`; otherwise it replies in
 * text, echoing the last function response. Every reply carries `usageMetadata`.
 */

import type { FakeProviderRequest } from "./fake-openai-responses.ts";

export interface FakeGemini {
  /** The provider base URL (`…/v1beta`). */
  baseUrl: string;
  requests: FakeProviderRequest[];
  close(): Promise<void>;
}

export const FAKE_GEMINI_USAGE = {
  promptTokenCount: 1300,
  candidatesTokenCount: 40,
  totalTokenCount: 1340,
};

type Part = { text?: string; functionResponse?: { response?: unknown } };

export function startFakeGemini(opts: { toolArgs: Record<string, unknown> }): FakeGemini {
  const requests: FakeProviderRequest[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || !path.endsWith(":streamGenerateContent"))
        return new Response(null, { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      requests.push({ path, headers: req.headers, body });
      const contents = (body.contents as { parts?: Part[] }[] | undefined) ?? [];
      const answered = contents.at(-1)?.parts?.find((p) => p.functionResponse);
      const declared = (body.tools as { functionDeclarations?: { name: string }[] }[] | undefined)
        ?.flatMap((t) => t.functionDeclarations ?? [])
        .at(0);
      const parts =
        answered || !declared
          ? [{ text: answered ? `The tool says: ${responseText(answered)}` : "Hello." }]
          : [{ functionCall: { name: declared.name, args: opts.toolArgs } }];
      const chunk = {
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
        usageMetadata: FAKE_GEMINI_USAGE,
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${http.port}/v1beta`,
    requests,
    close: async () => {
      await http.stop(true);
    },
  };
}

/** The tool's content in a function response, as the provider wraps it (`{ name, content }`). */
function responseText(part: Part): string {
  const content = (part.functionResponse?.response as { content?: unknown } | undefined)?.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}
