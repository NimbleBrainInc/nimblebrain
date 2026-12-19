/**
 * Compile-time proof that NimbleBrain's message types (`message.ts`) stay
 * assignable to and from the AI SDK's V4 provider types they mirror.
 *
 * The engine and the model client still take the SDK's types, and the history,
 * the door and the recorder hand them NimbleBrain's, so each pair must convert
 * both ways with no cast. `bun run check` fails here first if either side moves.
 * This file goes when the last SDK import does (ADR-0088).
 */

import type {
  LanguageModelV4Content,
  LanguageModelV4FilePart,
  LanguageModelV4Message,
  LanguageModelV4ReasoningPart,
  LanguageModelV4TextPart,
  LanguageModelV4ToolCallPart,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4ToolResultPart,
  LanguageModelV4Usage,
  SharedV4FileData,
  SharedV4ProviderMetadata,
  SharedV4ProviderOptions,
  JSONValue as V4JSONValue,
} from "@ai-sdk/provider";
import type {
  FileData,
  FilePart,
  JSONValue,
  Message,
  ModelUsage,
  ProviderMetadata,
  ProviderOptions,
  ReasoningPart,
  ResponseContent,
  TextPart,
  ToolCallPart,
  ToolResultOutput,
  ToolResultPart,
} from "./message.ts";

type Assert<T extends true> = T;
type BothWays<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export type MessageTypesMatchV4 = [
  Assert<BothWays<Message, LanguageModelV4Message>>,
  Assert<BothWays<Message[], LanguageModelV4Message[]>>,
  Assert<BothWays<TextPart, LanguageModelV4TextPart>>,
  Assert<BothWays<FilePart, LanguageModelV4FilePart>>,
  Assert<BothWays<ReasoningPart, LanguageModelV4ReasoningPart>>,
  Assert<BothWays<ToolCallPart, LanguageModelV4ToolCallPart>>,
  Assert<BothWays<ToolResultPart, LanguageModelV4ToolResultPart>>,
  Assert<BothWays<ToolResultOutput, LanguageModelV4ToolResultOutput>>,
  Assert<BothWays<ResponseContent, LanguageModelV4Content>>,
  Assert<BothWays<ResponseContent[], LanguageModelV4Content[]>>,
  Assert<BothWays<ModelUsage, LanguageModelV4Usage>>,
  Assert<BothWays<ProviderOptions, SharedV4ProviderOptions>>,
  Assert<BothWays<ProviderMetadata, SharedV4ProviderMetadata>>,
  Assert<BothWays<FileData, SharedV4FileData>>,
  Assert<BothWays<JSONValue, V4JSONValue>>,
];
