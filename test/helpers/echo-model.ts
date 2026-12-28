import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolCall,
  LanguageModelV4Usage,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import { isTitleCall, TEST_TITLE } from "./mock-model.ts";

/**
 * A queued response entry. Can be plain text or include tool calls.
 */
export interface EchoModelResponse {
  text?: string;
  /**
   * Reasoning (extended-thinking) content emitted before any text/tool_use.
   * When set, the stream produces reasoning-start/delta/end parts that
   * src/model/stream.ts must capture and push as a `reasoning` content block.
   */
  reasoning?: string;
  /**
   * Provider metadata to emit on the reasoning-end stream part. The
   * Anthropic SDK forwards thinking-block signatures here; tests use
   * this to verify multi-iteration round-trips preserve the signature.
   */
  reasoningProviderMetadata?: SharedV4ProviderMetadata;
  /**
   * Optional reasoning-token subtotal reported in usage.outputTokens.reasoning.
   * Tests use this to verify the engine forwards the breakdown on llm.done.
   */
  reasoningTokens?: number;
  toolCalls?: Array<{
    toolCallId: string;
    toolName: string;
    input: string; // stringified JSON
  }>;
  /**
   * Override the unified finish reason for this response. Defaults to
   * `tool-calls` when toolCalls are present, otherwise `stop`. Tests use
   * this to simulate length truncation, content filtering, etc.
   */
  finishReason?: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
  /** Provider-native finish reason (`finishReason.raw`) for this response. */
  finishReasonRaw?: string;
}

export interface EchoModelOptions {
  /** Pre-programmed response queue. Consumed FIFO; when empty, falls back to echo. */
  responses?: EchoModelResponse[];
  /** Answer title calls from the queue too, instead of with `TEST_TITLE` (`./mock-model.ts`). */
  scriptTitles?: boolean;
  provider?: string;
  modelId?: string;
}

/**
 * Test LanguageModelV4 that echoes the last user message or returns
 * pre-programmed responses (including tool calls) from a queue.
 */
export function createEchoModel(options?: EchoModelOptions): LanguageModelV4 {
  const queue = [...(options?.responses ?? [])];

  function extractLastUserText(callOptions: LanguageModelV4CallOptions): string {
    const messages = callOptions.prompt;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role === "user") {
        // Echo the user's authored text. The runtime prepends a
        // `<runtime-context>` head (current date / app state / matched skill) as
        // the first text part of the latest user message; a real model answers
        // the user's actual question, not the injected context, so skip it.
        for (const part of msg.content) {
          if (part.type === "text" && !part.text.startsWith("<runtime-context>")) {
            return part.text;
          }
        }
      }
    }
    return "[echo]";
  }

  function buildUsage(textLen: number, reasoningTokens?: number): LanguageModelV4Usage {
    const total = textLen + (reasoningTokens ?? 0);
    return {
      inputTokens: {
        total: textLen,
        noCache: textLen,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total,
        text: textLen,
        reasoning: reasoningTokens,
      },
    };
  }

  function buildFinishReason(hasToolCalls: boolean): LanguageModelV4FinishReason {
    return {
      unified: hasToolCalls ? "tool-calls" : "stop",
      raw: undefined,
    };
  }

  /** A title call's answer, apart from the queue (`isTitleCall`). */
  function titleResult() {
    return {
      content: [{ type: "text" as const, text: TEST_TITLE }],
      finishReason: buildFinishReason(false),
      usage: buildUsage(TEST_TITLE.length),
    };
  }

  function buildResult(callOptions: LanguageModelV4CallOptions): {
    content: LanguageModelV4Content[];
    finishReason: LanguageModelV4FinishReason;
    usage: LanguageModelV4Usage;
  } {
    const queued = queue.shift();

    if (queued) {
      const content: LanguageModelV4Content[] = [];

      if (queued.reasoning !== undefined) {
        content.push({
          type: "reasoning",
          text: queued.reasoning,
          ...(queued.reasoningProviderMetadata
            ? { providerMetadata: queued.reasoningProviderMetadata }
            : {}),
        });
      }

      if (queued.text !== undefined) {
        content.push({ type: "text", text: queued.text });
      }

      if (queued.toolCalls) {
        for (const tc of queued.toolCalls) {
          content.push({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
          } satisfies LanguageModelV4ToolCall);
        }
      }

      const hasToolCalls = queued.toolCalls && queued.toolCalls.length > 0;
      const textLen = queued.text?.length ?? 0;

      const finishReason: LanguageModelV4FinishReason = queued.finishReason
        ? { unified: queued.finishReason, raw: queued.finishReasonRaw }
        : { ...buildFinishReason(!!hasToolCalls), raw: queued.finishReasonRaw };

      return {
        content,
        finishReason,
        usage: buildUsage(textLen, queued.reasoningTokens),
      };
    }

    // Default echo behavior
    const text = extractLastUserText(callOptions);
    return {
      content: [{ type: "text", text }],
      finishReason: buildFinishReason(false),
      usage: buildUsage(text.length),
    };
  }

  return {
    specificationVersion: "v4",
    provider: options?.provider ?? "echo",
    modelId: options?.modelId ?? "echo-1",
    supportedUrls: {},

    async doGenerate(callOptions) {
      if (!options?.scriptTitles && isTitleCall(callOptions)) {
        return { ...titleResult(), warnings: [] };
      }
      const result = buildResult(callOptions);
      return {
        ...result,
        warnings: [],
      };
    },

    async doStream(callOptions) {
      const result =
        !options?.scriptTitles && isTitleCall(callOptions)
          ? titleResult()
          : buildResult(callOptions);
      const parts: LanguageModelV4StreamPart[] = [];

      // stream-start
      parts.push({ type: "stream-start", warnings: [] });

      // Emit content parts
      for (const item of result.content) {
        if (item.type === "reasoning") {
          parts.push({ type: "reasoning-start", id: "reasoning-0" });
          parts.push({ type: "reasoning-delta", id: "reasoning-0", delta: item.text });
          // Anthropic transports the thinking signature on a separate
          // reasoning-delta with empty text. Mirror that here when the
          // queued response provided providerMetadata so multi-iter
          // tests can verify signature round-trip.
          if (item.providerMetadata) {
            parts.push({
              type: "reasoning-delta",
              id: "reasoning-0",
              delta: "",
              providerMetadata: item.providerMetadata,
            });
          }
          parts.push({ type: "reasoning-end", id: "reasoning-0" });
        } else if (item.type === "text") {
          parts.push({ type: "text-start", id: "text-0" });
          parts.push({ type: "text-delta", id: "text-0", delta: item.text });
          parts.push({ type: "text-end", id: "text-0" });
        } else if (item.type === "tool-call") {
          const tc = item as LanguageModelV4ToolCall;
          // Real providers (Anthropic / OpenAI / Google) emit
          // tool-input-start, then a stream of tool-input-delta, then
          // tool-input-end *before* the assembled tool-call. Mirror
          // that shape so callModel's tool-input-* callbacks see the
          // signals they would in production. Stub deltas keep tests
          // realistic without requiring per-char fixtures.
          parts.push({
            type: "tool-input-start",
            id: tc.toolCallId,
            toolName: tc.toolName,
          });
          parts.push({
            type: "tool-input-delta",
            id: tc.toolCallId,
            delta: tc.input as string,
          });
          parts.push({ type: "tool-input-end", id: tc.toolCallId });
          parts.push({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
          });
        }
      }

      // finish
      parts.push({
        type: "finish",
        usage: result.usage,
        finishReason: result.finishReason,
      });

      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const part of parts) {
            controller.enqueue(part);
          }
          controller.close();
        },
      });

      return { stream };
    },
  };
}
