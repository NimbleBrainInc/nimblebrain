/**
 * The event vocabulary: the stored event types an implementation's projections read, each a
 * `$defs` entry named `event_<type>` with the type's dots as underscores (`user.message` is
 * `event_user_message`). Each entry is open and lists only the fields a projection reads;
 * the writer (the host) MAY store more, and readers ignore what they do not know. A type
 * not listed here is the writer's own: every reader ignores it. Nothing at runtime imports
 * this file.
 *
 * Every vocabulary type is unprefixed `<noun>.<verb>`, and a minor only ever adds such
 * names; a writer's own types MUST carry a reverse-DNS prefix (`<reverse-dns>.<name>`),
 * which the vocabulary never takes. `VOCABULARY_TYPE` is that grammar, and the emitter
 * refuses a vocabulary entry outside it.
 */

import { type TSchema, Type } from "@sinclair/typebox";

const RFC3339 = "An RFC 3339 instant in UTC, on the writer's clock.";

/** The grammar of a vocabulary type: unprefixed `<noun>.<verb>`, lowercase. */
export const VOCABULARY_TYPE = /^[a-z][a-z_]*\.[a-z][a-z_]*$/;

/** An open object: the fields listed, and whatever else the writer stores. */
function event(type: string, description: string, fields: Record<string, TSchema>) {
  if (!VOCABULARY_TYPE.test(type)) {
    throw new Error(`vocabulary type "${type}" is not unprefixed <noun>.<verb>`);
  }
  return Type.Object(
    {
      ts: Type.String({ description: RFC3339 }),
      type: Type.Literal(type),
      ...fields,
    },
    { additionalProperties: true, description },
  );
}

const RunId = Type.String({
  minLength: 1,
  description: "The run this event belongs to: the runId of its run.start.",
});

/** A content part: open, read by its `type`. */
const ContentParts = (description: string) =>
  Type.Array(Type.Object({ type: Type.String() }, { additionalProperties: true }), {
    description,
  });

const Usage = Type.Object(
  {
    inputTokens: Type.Optional(Type.Number()),
    outputTokens: Type.Optional(Type.Number()),
    cacheReadTokens: Type.Optional(Type.Number()),
    cacheWriteTokens: Type.Optional(Type.Number()),
    reasoningTokens: Type.Optional(Type.Number()),
  },
  {
    additionalProperties: true,
    description: "Token counts of one model call. Absent counts are 0.",
  },
);

const ResourceLink = Type.Object(
  {
    uri: Type.String(),
    name: Type.Optional(Type.String()),
    mimeType: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

export const EVENT_VOCABULARY: Record<string, TSchema> = {
  event_user_message: event(
    "user.message",
    "A person sent a message. Each one is one user message in a projection, in seq order. It also ends a run before it that has no terminal event: that run is interrupted.",
    {
      content: ContentParts(
        "The message's parts. A part {type: \"text\", text} is text the person wrote, unless it carries attached: true (text the host added for the model, such as an attachment's extracted text), which projections leave out of the message, the preview and search.",
      ),
      userId: Type.Optional(Type.String({ description: "Who sent it." })),
      files: Type.Optional(
        Type.Array(Type.Unknown(), { description: "The files attached to it, shown as given." }),
      ),
      pluginRequestAnswer: Type.Optional(
        Type.Unknown({
          description:
            "A value the writer attached to say which prompt of its own this message answers. It is opaque: a projection never reads it and passes it through verbatim as the user message's pluginRequestAnswer.",
        }),
      ),
    },
  ),
  event_run_start: event(
    "run.start",
    "A run began: the agent's reply to the turn. The events after it carrying its runId are its content, up to its run.done or run.error. A user.message or another run.start before either ends it as interrupted. Its message carries the stopReason of how it ended; a run with neither at the end of the conversation is open, and its message alone carries none.",
    { runId: RunId },
  ),
  event_llm_response: event(
    "llm.response",
    "One model call of a run. A run with at least one is an assistant message; its blocks follow these calls in seq order.",
    {
      runId: RunId,
      model: Type.Optional(
        Type.String({ description: "The model that answered. The last one read is lastModel." }),
      ),
      content: Type.Optional(
        ContentParts(
          'The call\'s parts: {type: "text", text}, {type: "reasoning", text}, and {type: "tool-call", toolCallId, toolName, input}.',
        ),
      ),
      usage: Type.Optional(Usage),
      llmMs: Type.Optional(Type.Number({ description: "The call's latency in milliseconds." })),
    },
  ),
  event_aux_usage: event(
    "aux.usage",
    "Token usage of a model call outside any run (a title, a compaction). It counts toward a conversation's totals and belongs to no message.",
    { usage: Type.Optional(Usage) },
  ),
  event_tool_start: event("tool.start", "A tool call of a run began.", {
    runId: RunId,
    id: Type.String({
      description: "The tool call's id: an llm.response tool-call part's toolCallId.",
    }),
    name: Type.Optional(
      Type.String({
        description:
          "The tool the call reached; when present it is shown in place of the tool-call part's toolName.",
      }),
    ),
    input: Type.Optional(
      Type.Unknown({
        description:
          "The call's arguments, as an object or its JSON text; when present it is shown in place of the tool-call part's input.",
      }),
    ),
  }),
  event_tool_done: event("tool.done", "A tool call of a run finished.", {
    runId: RunId,
    id: Type.String({
      description: "The tool call's id: an llm.response tool-call part's toolCallId.",
    }),
    ok: Type.Optional(Type.Boolean({ description: "Whether it succeeded. Absent reads as true." })),
    ms: Type.Optional(Type.Number({ description: "Its duration in milliseconds." })),
    output: Type.Optional(Type.String({ description: "Its text result." })),
    resourceUri: Type.Optional(Type.String({ description: "The UI resource it returned." })),
    resourceLinks: Type.Optional(Type.Array(ResourceLink)),
    structuredContent: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description:
          "The result's structuredContent, for a call with a UI resource: the inline view reads its state from it, so a reopened conversation hands it back.",
      }),
    ),
    held: Type.Optional(
      Type.Literal(true, {
        description:
          "The call did not run: it was held for its tool's guidance or instructions. Projections leave it out; its re-issue is the call shown.",
      }),
    ),
  }),
  event_skills_loaded: event(
    "skills.loaded",
    "The skills composed into a run's prompt. The last one of a run is its message's skillsLoaded.",
    {
      runId: RunId,
      skills: Type.Optional(
        Type.Array(
          Type.Object(
            {
              id: Type.String(),
              name: Type.String(),
              connector: Type.Optional(Type.String()),
              scope: Type.Optional(Type.String()),
              tokens: Type.Optional(Type.Number()),
              loadedBy: Type.Optional(Type.String()),
              reason: Type.Optional(Type.String()),
            },
            { additionalProperties: true },
          ),
        ),
      ),
      totalTokens: Type.Optional(Type.Number()),
    },
  ),
  event_run_done: event("run.done", "A run ended.", {
    runId: RunId,
    stopReason: Type.Optional(
      Type.String({
        description:
          'Why it ended, carried verbatim as the message\'s stopReason. "complete" is a finished reply; absent, or anything but a non-empty string, reads as "complete".',
      }),
    ),
  }),
  event_run_error: event(
    "run.error",
    'A run ended in an error. Its message\'s stopReason is "error".',
    { runId: RunId },
  ),
  event_metadata_title: event(
    "metadata.title",
    "The conversation's title. The last one in seq order is the title; update writes one.",
    { title: Type.String() },
  ),
};
