/**
 * A stand-in for OpenAI's Responses API (`POST …/responses`, streamed), the API
 * the AI SDK's OpenAI provider calls, so a test drives a real OpenAI provider
 * through its base URL with no network and no key.
 *
 * It answers like a minimal agent: holding no tool result yet, it calls the
 * first tool it is offered with `toolInput`; otherwise it replies in text,
 * echoing the last tool result. Every response reports `usage`.
 */

export interface FakeProviderRequest {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

export interface FakeOpenAIResponses {
  /** The provider base URL (`…/v1`). */
  baseUrl: string;
  requests: FakeProviderRequest[];
  close(): Promise<void>;
}

export const FAKE_OPENAI_USAGE = { input_tokens: 1100, output_tokens: 30 };

type Item = { type?: string; output?: unknown };

export function startFakeOpenAIResponses(opts: { toolInput: string }): FakeOpenAIResponses {
  const requests: FakeProviderRequest[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || !path.endsWith("/responses"))
        return new Response(null, { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      requests.push({ path, headers: req.headers, body });
      const input = Array.isArray(body.input) ? (body.input as Item[]) : [];
      const result = input.findLast((i) => i.type === "function_call_output");
      const tool = (body.tools as { name: string }[] | undefined)?.[0];
      const output =
        result || !tool
          ? message(result ? `The tool says: ${toolOutput(result.output)}` : "Hello.")
          : functionCall(tool.name, opts.toolInput);
      const head = { id: "resp_fake", created_at: 0, model: String(body.model) };
      return sse([
        { type: "response.created", response: head },
        ...output,
        { type: "response.completed", response: { ...head, usage: FAKE_OPENAI_USAGE } },
      ]);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${http.port}/v1`,
    requests,
    close: async () => {
      await http.stop(true);
    },
  };
}

function toolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((p: { text?: string }) => p.text ?? "").join("");
  return JSON.stringify(output);
}

function functionCall(name: string, args: string): unknown[] {
  const item = { type: "function_call", id: "fc_fake", call_id: "call_fake", name, arguments: "" };
  return [
    { type: "response.output_item.added", output_index: 0, item },
    {
      type: "response.function_call_arguments.delta",
      item_id: "fc_fake",
      output_index: 0,
      delta: args,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, arguments: args, status: "completed" },
    },
  ];
}

function message(text: string): unknown[] {
  const item = { type: "message", id: "msg_fake" };
  return [
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: "msg_fake", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
  ];
}

function sse(events: unknown[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
