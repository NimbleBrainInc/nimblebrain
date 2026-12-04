/**
 * The private tools' schemas, and the schemas they share: the TypeBox authoring source for
 * the `$defs` entries of every tool `contract.ts` marks private, the conversation id grammar
 * (`conversation_id`) and the event vocabulary (`events.ts`).
 *
 * The emitted document (`schemas/contracts/conversations/v1/contract.json`) is
 * the published contract; this file is where those schemas are written.
 * `contracts/scripts/emit-contracts.ts` turns it into JSON, and `--check` fails when the
 * committed document differs. Nothing at runtime imports this file. The public
 * tools are authored beside it, in `public.ts`.
 *
 * Scope (workspace and owner), principal, clock and the contract version are never
 * arguments: they are carried by the call's authenticated context (CONTRACT.md, "Scope and
 * principal").
 *
 * Every private input is closed (host-context §9), so a field this version does not define is
 * refused, never ignored. A stored event is the one open value: it is the writer's own data.
 */

import { type TObject, type TProperties, type TSchema, Type } from "@sinclair/typebox";
import { EVENT_VOCABULARY } from "./events.ts";

const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);

/** A private input: closed, so a field it does not define is refused (host-context §9). */
const Input = <T extends TProperties>(properties: T): TObject<T> =>
  Type.Object(properties, { additionalProperties: false });

/** A pointer to a schema the document shares. */
const Shared = (name: string) => Type.Unsafe({ $ref: `#/$defs/${name}` });

/**
 * The grammar of a conversation id. A reader (a host, a runner) reads the pattern from the
 * document instead of restating it.
 */
export const ConversationId = Type.String({
  pattern: "^conv_[0-9a-f]{16}$",
  description:
    "A conversation id: conv_ and 16 lowercase hexadecimal digits. Unique within a workspace, across its owners. The implementation mints one when create names none; the host MAY name one it minted itself.",
});

/** An event as stored: a timestamp, a type, and the fields its type defines. */
export const StoredEvent = Type.Object(
  {
    ts: Type.String({
      description:
        "When the event happened: an RFC 3339 instant in UTC, on the writer's clock. Ordering never comes from it; seq orders events.",
    }),
    type: Type.String({
      description:
        "What happened. A type the vocabulary names (an event_<type> entry, dots as underscores) has the fields that entry lists; any other type is the writer's own and readers ignore it. Vocabulary types are unprefixed <noun>.<verb>, and a minor only ever adds such names, so every unprefixed name is reserved to the vocabulary. A writer's own types MUST carry a reverse-DNS prefix under a domain it controls (<reverse-dns>.<name>, such as com.example.note.pinned), which the vocabulary never takes; a writer MUST NOT store an unprefixed type the vocabulary does not name. append_events does not check this: an unknown unprefixed type may be a later minor's.",
    }),
  },
  {
    additionalProperties: true,
    description:
      "A stored event. append_events checks only this shape; events returns each event as written, except that object keys MAY be reordered.",
  },
);

/** A conversation as `create` answers it, projected from the events it was created with. */
export const CreatedConversation = Type.Object({
  id: Shared("conversation_id"),
  createdAt: Type.String({ description: "The create call's context now." }),
  updatedAt: Type.String({
    description: "The last event's ts when create wrote events; otherwise equal to createdAt.",
  }),
  title: Nullable(
    Type.String({ description: "The last metadata.title event's title; null when none." }),
  ),
  lastModel: Nullable(
    Type.String({ description: "The last llm.response event's model; null when none." }),
  ),
});

/** A conversation's last `seq`: the seq of its last event, 0 when it has none. */
const LastSeq = (description: string) => Type.Integer({ minimum: 0, description });

/** The most events one `events` page answers, whatever its size bound allows. */
const EVENTS_LIMIT_MAX = 5000;
/** The page `events` answers when `limit` is omitted. */
const EVENTS_LIMIT_DEFAULT = 1000;

/** Every private tool: name → input and output schema. */
export const PRIVATE_SCHEMAS = {
  create: {
    input: Input({
      id: Type.Optional(Shared("conversation_id")),
      events: Type.Optional(
        Type.Array(Shared("event"), {
          description:
            "The conversation's first events, written with it in one step: they take seq 1 to n, and the conversation exists with all of them or not at all.",
        }),
      ),
    }),
    output: Type.Object({
      conversation: CreatedConversation,
      lastSeq: LastSeq("The last event create wrote: the number of events, 0 when none."),
    }),
  },
  events: {
    input: Input({
      id: Type.String(),
      afterSeq: Type.Optional(
        Type.Integer({ minimum: 0, description: "Answer events after this seq. Default: 0." }),
      ),
      throughSeq: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: "Answer no event after this seq: the snapshot bound a reader holds.",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: EVENTS_LIMIT_MAX,
          description: `The most events to answer. Default: ${EVENTS_LIMIT_DEFAULT}. The implementation MAY answer fewer to bound a page's size, and never answers none while an event after afterSeq (and through throughSeq) exists.`,
        }),
      ),
    }),
    output: Type.Object({
      events: Type.Array(Type.Object({ seq: Type.Integer(), event: Shared("event") }), {
        description:
          "Events in seq order, consecutive from afterSeq + 1. Empty only when none exists after afterSeq (and through throughSeq), or the conversation is not in scope.",
      }),
      lastSeq: Type.Integer({
        description: "The conversation's last seq now, whatever the page holds; 0 when none.",
      }),
    }),
  },
  append_events: {
    input: Input({
      id: Type.String(),
      events: Type.Array(Shared("event")),
      expectedSeq: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            "Append only when the conversation's last seq equals this, judged in the same step as the write; otherwise fail seq_conflict and write nothing. Absent: append whatever the last seq is.",
        }),
      ),
    }),
    output: Type.Object({
      lastSeq: LastSeq("The conversation's last seq after the batch: its last event's."),
    }),
  },
  delete: {
    input: Input({ id: Type.String() }),
    output: Type.Object({ deleted: Type.Boolean() }),
  },
  delete_workspace: {
    input: Input({}),
    output: Type.Object({
      removed: Type.Object(
        {
          conversations: Type.Integer({
            minimum: 0,
            description: "The conversations removed, across every owner, with their events.",
          }),
        },
        { additionalProperties: false },
      ),
    }),
  },
} as const satisfies Record<string, { input: TSchema; output: TSchema }>;

/** The schemas tools share, emitted as `$defs` entries under these names. */
export const SHARED: Record<string, TSchema> = {
  conversation_id: ConversationId,
  event: StoredEvent,
  ...EVENT_VOCABULARY,
};

export type PrivateToolName = keyof typeof PRIVATE_SCHEMAS;
