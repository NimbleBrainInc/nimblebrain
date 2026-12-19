/**
 * NimbleBrain's message, content-part and usage types.
 *
 * These describe the conversation log as it is stored (`StoredMessage`), the
 * history a runtime is handed (`ResolvedRun.messages`) and the history the agent
 * contract carries, so they belong to NimbleBrain: a model library's major
 * version never changes what a stored conversation means (ADR-0088).
 *
 * Every shape is structurally the AI SDK's V4 provider shape it is named after
 * (`Message` is `LanguageModelV4Message`, `ResponseContent` is
 * `LanguageModelV4Content`, `ModelUsage` is `LanguageModelV4Usage`), so stored
 * data and the ACP transcript read the same. `message-compat.ts` holds the two
 * assignable both ways while the code that calls a model still takes the SDK's.
 *
 * This module imports nothing, so every layer may import it.
 */

// ── Shared ──────────────────────────────────────────────────────────

export type JSONValue =
  | null
  | string
  | number
  | boolean
  | Readonly<JSONObject>
  | readonly JSONValue[];

export type JSONObject = { [key: string]: JSONValue | undefined };

/** Provider-keyed options sent with a message or part (`{ anthropic: { cacheControl } }`). */
export type ProviderOptions = Record<string, JSONObject>;

/** Provider-keyed metadata a model returned with a content part. */
export type ProviderMetadata = Record<string, JSONObject>;

/** A provider's own handle for a file it holds, keyed by provider. */
type ProviderReference = Record<string, string> & { type?: never };

interface FileDataData {
  type: "data";
  data: Uint8Array | string;
}

interface FileDataUrl {
  type: "url";
  url: URL;
}

interface FileDataReference {
  type: "reference";
  reference: ProviderReference;
}

interface FileDataText {
  type: "text";
  text: string;
}

/** A file's bytes: inline (`{ type: "data", data }`), a URL, a provider reference, or text. */
export type FileData = FileDataData | FileDataUrl | FileDataReference | FileDataText;

// ── Messages (prompt side) ──────────────────────────────────────────

/** One message of a conversation's history. */
export type Message = (
  | { role: "system"; content: string }
  | { role: "user"; content: Array<TextPart | FilePart> }
  | {
      role: "assistant";
      content: Array<
        | TextPart
        | FilePart
        | CustomPart
        | ReasoningPart
        | ReasoningFilePart
        | ToolCallPart
        | ToolResultPart
      >;
    }
  | { role: "tool"; content: Array<ToolResultPart | ToolApprovalResponsePart> }
) & { providerOptions?: ProviderOptions };

export interface TextPart {
  type: "text";
  text: string;
  providerOptions?: ProviderOptions;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  providerOptions?: ProviderOptions;
}

export interface ReasoningFilePart {
  type: "reasoning-file";
  data: FileDataData | FileDataUrl;
  mediaType: string;
  providerOptions?: ProviderOptions;
}

/** A provider-specific part, `kind` as `{provider}.{type}`. */
export interface CustomPart {
  type: "custom";
  kind: `${string}.${string}`;
  providerOptions?: ProviderOptions;
}

export interface FilePart {
  type: "file";
  filename?: string;
  data: FileData;
  mediaType: string;
  providerOptions?: ProviderOptions;
}

export interface ToolCallPart {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  input: unknown;
  providerExecuted?: boolean;
  providerOptions?: ProviderOptions;
}

export interface ToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: ToolResultOutput;
  providerOptions?: ProviderOptions;
}

export interface ToolApprovalResponsePart {
  type: "tool-approval-response";
  approvalId: string;
  approved: boolean;
  reason?: string;
  providerOptions?: ProviderOptions;
}

export type ToolResultOutput =
  | { type: "text"; value: string; providerOptions?: ProviderOptions }
  | { type: "json"; value: JSONValue; providerOptions?: ProviderOptions }
  | { type: "execution-denied"; reason?: string; providerOptions?: ProviderOptions }
  | { type: "error-text"; value: string; providerOptions?: ProviderOptions }
  | { type: "error-json"; value: JSONValue; providerOptions?: ProviderOptions }
  | {
      type: "content";
      value: Array<
        | { type: "text"; text: string; providerOptions?: ProviderOptions }
        | {
            type: "file";
            data: FileData;
            mediaType: string;
            filename?: string;
            providerOptions?: ProviderOptions;
          }
        | { type: "custom"; providerOptions?: ProviderOptions }
      >;
    };

// ── Response content (what a model call returned) ───────────────────

/**
 * One part of what a model call returned, as an assistant response is recorded
 * (`llm.response` content). Response-side, so a tool call's `input` is the raw
 * JSON string and parts carry `providerMetadata`, unlike a `Message` part.
 */
export type ResponseContent =
  | { type: "text"; text: string; providerMetadata?: ProviderMetadata }
  | { type: "reasoning"; text: string; providerMetadata?: ProviderMetadata }
  | { type: "custom"; kind: `${string}.${string}`; providerMetadata?: ProviderMetadata }
  | {
      type: "reasoning-file";
      mediaType: string;
      data: FileDataData | FileDataUrl;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "file";
      mediaType: string;
      data: FileDataData | FileDataUrl;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "tool-approval-request";
      approvalId: string;
      toolCallId: string;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "source";
      sourceType: "url";
      id: string;
      url: string;
      title?: string;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "source";
      sourceType: "document";
      id: string;
      mediaType: string;
      title: string;
      filename?: string;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: string;
      providerExecuted?: boolean;
      dynamic?: boolean;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      result: NonNullable<JSONValue>;
      isError?: boolean;
      preliminary?: boolean;
      dynamic?: boolean;
      providerMetadata?: ProviderMetadata;
    };

// ── Usage ───────────────────────────────────────────────────────────

/** The token counts one model call reported; a count the provider did not report is `undefined`. */
export type ModelUsage = {
  inputTokens: {
    total: number | undefined;
    noCache: number | undefined;
    cacheRead: number | undefined;
    cacheWrite: number | undefined;
  };
  outputTokens: {
    total: number | undefined;
    text: number | undefined;
    reasoning: number | undefined;
  };
  raw?: JSONObject;
};
