/**
 * The Chat Completions body Cloudflare Workers AI's gpt-oss models accept.
 *
 * Workers AI checks gpt-oss requests against a narrower schema than OpenAI's,
 * and `@ai-sdk/openai-compatible` sends two shapes it refuses with a 400 ("Bad
 * input: … Type mismatch of '/messages/N/content'"):
 *
 * - a user message whose `content` is an array of text parts, which the adapter
 *   sends whenever a message has more than one part. The runtime's user turns
 *   always do: the runtime context, then the person's text.
 * - an assistant message that only calls tools, which the adapter sends with
 *   `content: null`.
 *
 * So the parts of an all-text user message are joined by a blank line into one
 * string, and a tool-calling assistant message without text gets `""`. Both
 * are what OpenAI's schema also allows, and Workers AI's other models take
 * either form (measured against the live API), so every Cloudflare request is
 * sent this way. A user message with an image or a file part keeps its array.
 */

type Message = { role?: unknown; content?: unknown; tool_calls?: unknown };

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  const p = part as { type?: unknown; text?: unknown } | null;
  return p?.type === "text" && typeof p.text === "string";
}

function acceptedMessage(message: Message): Message {
  if (message.role === "user" && Array.isArray(message.content)) {
    const parts: unknown[] = message.content;
    if (parts.length > 0 && parts.every(isTextPart)) {
      return { ...message, content: parts.map((p) => (p as { text: string }).text).join("\n\n") };
    }
  }
  if (message.role === "assistant" && message.content == null && message.tool_calls) {
    return { ...message, content: "" };
  }
  return message;
}

export function cloudflareRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  return { ...body, messages: (body.messages as Message[]).map(acceptedMessage) };
}
