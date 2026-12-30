import { type Static, Type } from "@sinclair/typebox";
import { ObjectUnion, StringEnum } from "./_shared.ts";

/**
 * Canonical urgency vocabulary, ordered least to most urgent. Single source of
 * truth: the TypeBox enum below, the {@link NotificationLevel} type, and the
 * domain's rank map (`src/notifications/types.ts`) all derive from this array,
 * so a fourth level is added in exactly one place.
 *
 * It lives here rather than in `src/notifications/` for the same reason
 * `USAGE_GROUP_BYS` does: this directory is the one the web codegen compiles,
 * and it must stay self-contained.
 */
export const NOTIFICATION_LEVELS = ["info", "attention", "urgent"] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

/** Page sizes for every notification list — the tool and the store. */
export const NOTIFICATION_LIST_DEFAULT_LIMIT = 20;
export const NOTIFICATION_LIST_MAX_LIMIT = 100;

export const NotificationsListInput = Type.Object({
  unreadOnly: Type.Optional(
    Type.Boolean({ description: "Only items nobody has marked read. Default: false." }),
  ),
  level: Type.Optional(
    StringEnum(NOTIFICATION_LEVELS, {
      description:
        "Minimum level, not an exact match: `attention` also returns `urgent`. " +
        "Levels are advisory, chosen by the connector that emitted the item.",
    }),
  ),
  source: Type.Optional(
    Type.String({
      maxLength: 128,
      description: "Only items from this connector, by its server name (e.g. `acme`).",
    }),
  ),
  after: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Only items with a `seq` greater than this. Pass back the `cursor` from your last " +
        'call: with the default newest-first order that means "what has arrived since", and ' +
        'with `order: "asc"` it walks forward through a backlog one page at a time.',
    }),
  ),
  before: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Only items with a `seq` less than this. With the default newest-first order, pass " +
        "the lowest `seq` you hold to read the page before it; `hasMore` says whether one is left.",
    }),
  ),
  ids: Type.Optional(
    Type.Array(Type.String({ minLength: 3, maxLength: 512 }), {
      minItems: 1,
      maxItems: NOTIFICATION_LIST_MAX_LIMIT,
      description:
        "Only these items, by id. How a link to one item finds it, and its `seq`, whatever its age.",
    }),
  ),
  since: Type.Optional(
    Type.String({
      maxLength: 64,
      description:
        "Only items whose `timestamp` (when the fact happened) is at or after this ISO 8601 " +
        "instant.",
    }),
  ),
  query: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description: "Only items whose title or event name contains this text, ignoring case.",
    }),
  ),
  order: Type.Optional(
    StringEnum(["desc", "asc"] as const, {
      description:
        'Newest first (`desc`, the default) answers "what is new". `asc` answers "what did ' +
        'I miss" and is the one that pages: repeat with `after` set to the previous ' +
        "`cursor` to walk a backlog forward.",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: NOTIFICATION_LIST_MAX_LIMIT,
      description: `Page size. Default ${NOTIFICATION_LIST_DEFAULT_LIMIT}, maximum ${NOTIFICATION_LIST_MAX_LIMIT}.`,
    }),
  ),
});
export type NotificationsListInput = Static<typeof NotificationsListInput>;

/**
 * Every unread item a list's filters cover, however many pages that is. The
 * filters are `NotificationsListInput`'s own, so the two cannot come to mean
 * different things.
 *
 * Closed, and `source` may not be empty: a filter that is ignored widens the
 * mark to items the caller meant to leave out, and nothing puts them back.
 */
export const NotificationsMarkReadMatching = Type.Object(
  {
    /**
     * Required: read state is shared, so a mark by filter stops at what the
     * caller has seen rather than clearing an item that arrived a moment before.
     */
    through: Type.Number({
      minimum: 0,
      description:
        "Only items with a `seq` at or below this. Pass the `cursor` from a newest-first " +
        "`notifications__list` with the same filters, so nothing that arrived since is marked.",
    }),
    level: NotificationsListInput.properties.level,
    source: Type.Optional(
      Type.String({ ...NotificationsListInput.properties.source, minLength: 1 }),
    ),
    since: NotificationsListInput.properties.since,
    query: NotificationsListInput.properties.query,
  },
  { additionalProperties: false },
);
export type NotificationsMarkReadMatching = Static<typeof NotificationsMarkReadMatching>;

export const NotificationsMarkReadInput = Type.Object(
  {
    ids: Type.Optional(
      Type.Array(Type.String({ minLength: 3, maxLength: 512 }), {
        minItems: 1,
        maxItems: NOTIFICATION_LIST_MAX_LIMIT,
        description:
          "Notification ids, exactly as `notifications__list` returned them. Pass this or " +
          "`matching`, not both.",
      }),
    ),
    matching: Type.Optional(NotificationsMarkReadMatching),
  },
  { additionalProperties: false },
);
export type NotificationsMarkReadInput = Static<typeof NotificationsMarkReadInput>;

// -- Output schemas (AGENTS.md 2.1) ---------------------------------------
//
// Every output here stays open (no `additionalProperties: false`) and carries
// no length or pattern bound: the inbox and the delivery ledger are read back
// from disk, and a stored value an input bound would refuse must still list.

/**
 * Where one route target stands for one notification.
 *
 * Four of the six are terminal because retrying changes nothing until
 * configuration does, and the split is the delivering side's own — the
 * unattended dispatch's for a tool, the tasks event trigger's for an
 * agent — read rather than re-derived:
 *
 * | Outcome | Terminal | Means |
 * |---|---|---|
 * | `pending` | no | a tool target, written before the attempt; a retry is due |
 * | `deferred` | no | an agent target inside its task's debounce window |
 * | `delivered` | yes | the tool ran, or the task's run started |
 * | `denied` | yes | a gate refused the author this tool, or the route names no task of theirs that takes events |
 * | `skipped` | yes | the author is no longer a member, or the task is off or declined the item |
 * | `failed` | yes | the work was owed and did not happen |
 *
 * The two non-terminal outcomes are what make the ledger the delivery state
 * rather than a report of it: the row is written before the first attempt, so a
 * runtime that restarts mid-delivery finds the work on disk. It resumes a
 * `pending` tool row; it closes out a `deferred` agent row, because a debounce
 * window lives only in the memory of the process that opened it. There is no
 * queue anywhere else holding either fact.
 */
export const DELIVERY_OUTCOMES = [
  "pending",
  "delivered",
  "deferred",
  "denied",
  "skipped",
  "failed",
] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

/** Which kind of target a route's `deliver` entry names. */
export const DELIVERY_TARGET_KINDS = ["tool", "agent"] as const;

/**
 * How one route target fared for one notification.
 *
 * The ledger is what makes a failed delivery visible instead of silent: a
 * notification that reached the inbox and never reached the Slack channel it
 * was routed to looks identical to one nobody routed, unless the attempt is
 * recorded.
 *
 * A row's identity is `(routeId, target, index)` — the **slot** in the route's
 * `deliver` list, not the name it points at. A route may legitimately name one
 * tool twice with different arguments ("post to #outbound and to #alerts"),
 * and those are two deliveries that can fail independently; keying on the name
 * alone would let the second overwrite the first and report a message that
 * never landed as delivered.
 *
 * It lives in this directory rather than in `src/notifications/` because it
 * crosses to the web on `NotificationView`, and this is the one directory the
 * web codegen compiles; the domain re-exports it.
 *
 * Every row the ledger has ever held carries the required fields: the
 * delivery writer that introduced the ledger stamps all of them, and nothing
 * wrote a row before it.
 */
export const DeliveryRecord = Type.Object({
  /** The route that matched, from the workspace record. */
  routeId: Type.String(),
  /** What the route aimed at — a tool name, or a task id. */
  target: Type.String(),
  /** Position in the route's `deliver` list. Part of the row's identity. */
  index: Type.Number(),
  /** Which kind of target `target` names. */
  kind: StringEnum(DELIVERY_TARGET_KINDS),
  attempts: Type.Number(),
  lastError: Type.Optional(Type.String()),
  outcome: StringEnum(DELIVERY_OUTCOMES),
  /**
   * Why, for a non-`delivered` outcome — the dispatch's own classification
   * (`owner_not_member`, `timeout`, `tool_error`, …), or `awaiting_offer` for a
   * deferred agent target. Opaque to the browser, which renders it as text.
   */
  classification: Type.Optional(Type.String()),
  /** ISO 8601 instant this row last changed. */
  updatedAt: Type.String(),
  /** ISO 8601 instant the next attempt is due. Present only while `pending`. */
  nextAttemptAt: Type.Optional(Type.String()),
});
export type DeliveryRecord = Static<typeof DeliveryRecord>;

/**
 * The wire shape of one inbox item — what `notifications__list` returns, and
 * the only projection of a stored record that leaves the runtime.
 *
 * It is a flattening of the stored record, not a subset with a policy in it:
 * the presentation block is resolved with its defaults applied and the
 * envelope's identity fields are lifted beside it.
 *
 * `data` is the emitting server's own structured payload, forwarded verbatim.
 * No runtime code reads a field of it — it crosses this boundary the way a
 * tool result's `structuredContent` does, and carries exactly as much
 * authority: it is data a connector wrote, not an instruction.
 */
export const NotificationView = Type.Object({
  /** `<source>:<eventId>`. What `notifications__mark_read` is addressed with. */
  id: Type.String(),
  /** Monotonic position in this workspace's inbox. */
  seq: Type.Number(),
  /** The connector that emitted it, stamped by the runtime. */
  source: Type.String(),
  /** The server's own event name. */
  name: Type.String(),
  /** The level the emitting connector chose. */
  level: StringEnum(NOTIFICATION_LEVELS),
  /**
   * The level routes were matched against, when the workspace's ceiling for
   * this source held it below {@link level}. Absent when nothing was clamped,
   * because an unclamped item's effective level IS its level and a second copy
   * of one value is a field that can disagree with itself.
   *
   * Stamped when the item was written, not derived on read: it records the
   * ceiling that was in force at the moment routes were evaluated, which is
   * what explains why one did or did not fire. Lowering a ceiling afterwards
   * does not rewrite history.
   */
  effectiveLevel: Type.Optional(StringEnum(NOTIFICATION_LEVELS)),
  title: Type.String(),
  subject: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  link: Type.Optional(Type.Object({ resource: Type.String() })),
  /** When the emitting server says the fact happened. */
  timestamp: Type.String(),
  /** When this runtime wrote it. */
  receivedAt: Type.String(),
  /**
   * When somebody marked it read. **Read state is shared across the
   * workspace**, deliberately: a notification is authored by a connector, not
   * by a person, so the queue it forms is the workspace's and "has anyone
   * dealt with this" is the question it answers. {@link readBy} names who,
   * which is the field that keeps the choice visible in the record instead of
   * implied by its absence.
   */
  readAt: Type.Optional(Type.String()),
  /** The member who marked it read. Absent while unread. */
  readBy: Type.Optional(Type.String()),
  /**
   * One row per route target that matched. Absent while none has — an empty
   * ledger is not a fact worth rendering, and omitting it keeps every item in
   * a routeless workspace one field smaller.
   */
  deliveries: Type.Optional(Type.Array(DeliveryRecord)),
  data: Type.Record(Type.String(), Type.Unknown()),
});
export type NotificationView = Static<typeof NotificationView>;

export const NotificationsListOutput = Type.Object({
  notifications: Type.Array(NotificationView),
  /**
   * Items nobody has marked read in this workspace's whole inbox, whatever
   * the filters. A page is capped, so its own unread rows are not this count.
   */
  unread: Type.Number(),
  /**
   * Unread items these filters match across the whole inbox, not just this
   * page: `before`, `after` and `limit` do not narrow it. What
   * `notifications__mark_read` with the same filters would mark.
   */
  unreadMatching: Type.Number(),
  /**
   * Whether more items match these filters beyond this page, in the direction
   * it was read. Newest first, that means a `before` read would return more.
   */
  hasMore: Type.Boolean(),
  /**
   * Highest `seq` in this page, absent when the page is empty. Pass it back as
   * `after` to continue — forward through a backlog under `order: "asc"`, or
   * as a "what has arrived since" mark under the default newest-first order,
   * which does not walk backwards.
   */
  cursor: Type.Optional(Type.Number()),
});
export type NotificationsListOutput = Static<typeof NotificationsListOutput>;

export const NotificationsMarkReadOutput = Type.Object({
  /** How many items were unread in this workspace and are now read. */
  markedCount: Type.Number(),
  /**
   * Which ones, when the call named `ids`. A mark by filter answers with the
   * count alone: it can cover thousands of items, and the caller named none.
   */
  marked: Type.Optional(Type.Array(Type.String())),
  /**
   * Ids that named nothing markable here — unknown, already read, malformed,
   * or belonging to another workspace, which this session cannot reach. Absent
   * for a mark by filter.
   */
  skipped: Type.Optional(Type.Array(Type.String())),
});
export type NotificationsMarkReadOutput = Static<typeof NotificationsMarkReadOutput>;

// -- The settings surface: source ceilings and routes ----------------------

/**
 * Level a newly declared source is held to until an admin raises it.
 *
 * Declaring an outbox grants nothing on its own: a connector can put items in
 * the inbox by declaring one, but a route above this ceiling does not fire for
 * it until a workspace admin says so. `info` is the floor of the
 * vocabulary, so the default is "nothing this source emits reaches a route that
 * asks for urgency".
 */
export const DEFAULT_SOURCE_MAX_LEVEL: NotificationLevel = "info";

/** Longest `id` / `source` / tool / task name a route may name. */
const ROUTE_NAME_MAX = 200;

/** `rt_<hex>` when the runtime mints one; an admin-supplied id is any slug. */
const ROUTE_ID_PATTERN = "^[a-zA-Z0-9_-]{1,64}$";

/**
 * The event-name glob a route matches on.
 *
 * Event names are the emitting server's own dotted, lower-case strings and the
 * runtime never enumerates them, so this is a shape check and not a vocabulary:
 * it admits the characters a name can contain plus `*`, and nothing else. That
 * keeps a match expression from carrying a regex, a path, or a template.
 */
const ROUTE_NAME_GLOB_PATTERN = "^[a-zA-Z0-9._*-]{1,200}$";

/**
 * The only placeholders a `kind: "tool"` input may carry.
 *
 * Four are resolved from the notification's presentation block — which is why
 * `data` is absent: the runtime does not read a connector's payload, so it
 * cannot template out of one. Mustache-style, no logic. A route naming anything
 * else is rejected at write time rather than rendering the literal braces into
 * somebody's Slack channel.
 *
 * **`inbox.url` is the host's own, and it is the only one a reader outside the
 * shell can act on.** `link.resource` is whatever URI the emitting server chose
 * — usually a `ui://` or a scheme of its own — and only the web shell can
 * resolve one of those into a page. Delivered to Slack, mail or WhatsApp it is
 * inert text. `inbox.url` is an absolute `https://` address of the item in this
 * workspace's inbox, so a route that reaches a human somewhere else can give
 * them a way back.
 */
export const NOTIFICATION_PLACEHOLDERS = [
  "title",
  "body",
  "subject",
  "link.resource",
  "inbox.url",
] as const;
export type NotificationPlaceholder = (typeof NOTIFICATION_PLACEHOLDERS)[number];

export const NotificationRouteMatch = Type.Object(
  {
    source: Type.Optional(
      Type.String({
        maxLength: ROUTE_NAME_MAX,
        description: "Exact connector server name. Omit to match every source in this workspace.",
      }),
    ),
    name: Type.Optional(
      Type.String({
        pattern: ROUTE_NAME_GLOB_PATTERN,
        description:
          "Glob over the event name the server chose, e.g. `domain.*`. Omit to match every name.",
      }),
    ),
    level: Type.Optional(
      StringEnum(NOTIFICATION_LEVELS, {
        description:
          "Minimum level, not an exact match. A level above the source's ceiling never fires " +
          "until an admin raises that ceiling.",
      }),
    ),
  },
  {
    additionalProperties: false,
    description:
      "All three are optional; an empty match is every notification this workspace receives.",
  },
);
export type NotificationRouteMatch = Static<typeof NotificationRouteMatch>;

/**
 * The templated arguments for a `kind: "tool"` target.
 *
 * Deliberately an open object: it is the target tool's own input, whose schema
 * belongs to that tool and not to this one. String values may carry the
 * placeholders in {@link NOTIFICATION_PLACEHOLDERS}; the handler rejects any
 * other `{{…}}`.
 */
const NotificationDeliverInput = Type.Unsafe<Record<string, unknown>>({
  type: "object",
  properties: {},
  additionalProperties: true,
  description:
    "Arguments for the tool, as its own schema expects them. String values may contain " +
    "{{title}}, {{body}}, {{subject}} and {{link.resource}} — no other placeholder is resolved.",
});

export const NotificationDeliverTarget = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("tool"),
      tool: Type.String({
        maxLength: ROUTE_NAME_MAX,
        description:
          "A tool installed in this workspace, as `<connector>__<tool>`. A name outside that " +
          "set is rejected.",
      }),
      input: Type.Optional(NotificationDeliverInput),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("agent"),
      task: Type.String({
        maxLength: ROUTE_NAME_MAX,
        description: "A task of yours in this workspace, by id.",
      }),
    },
    { additionalProperties: false },
  ),
]);
export type NotificationDeliverTarget = Static<typeof NotificationDeliverTarget>;

/** Most targets one route may fan out to. */
export const NOTIFICATION_ROUTE_MAX_DELIVER = 5;
/** Most routes one workspace may hold. */
export const NOTIFICATION_ROUTES_MAX = 50;
/**
 * Most sources one workspace may hold a ceiling for.
 *
 * The map lives on the workspace record, and the inbound-delivery door reads
 * every workspace record in full on every delivery — a walk that stays cheap
 * only because those records stay small. A ceiling is one entry per connector
 * that ever declared an outbox, so this bound is far above any real workspace
 * and exists to keep an unbounded key space off that path.
 */
export const NOTIFICATION_SOURCES_MAX = 200;

/**
 * One route as the editor writes it.
 *
 * `createdBy` is absent by construction, not filtered: the schema is closed, so
 * a body carrying it — or an `as`, or any other principal-shaped field — is
 * refused by the validator before the handler runs. The principal a route
 * dispatches under is stamped from the authenticated identity, and a field the
 * caller could set would be the impersonation this design forbids.
 */
export const NotificationRouteInput = Type.Object(
  {
    id: Type.Optional(
      Type.String({
        pattern: ROUTE_ID_PATTERN,
        description:
          "Keep an existing route's id to edit it in place. Omit and the runtime mints one.",
      }),
    ),
    match: NotificationRouteMatch,
    deliver: Type.Array(NotificationDeliverTarget, {
      minItems: 1,
      maxItems: NOTIFICATION_ROUTE_MAX_DELIVER,
      description: "Where a matching notification goes. At least one target.",
    }),
  },
  { additionalProperties: false },
);
export type NotificationRouteInput = Static<typeof NotificationRouteInput>;

export const NotificationsSetRoutesInput = Type.Object(
  {
    routes: Type.Array(NotificationRouteInput, {
      maxItems: NOTIFICATION_ROUTES_MAX,
      description:
        "The workspace's whole route list, replacing what is stored. Send an empty array to " +
        "remove every route.",
    }),
  },
  { required: ["routes"], additionalProperties: false },
);
export type NotificationsSetRoutesInput = Static<typeof NotificationsSetRoutesInput>;

export const NotificationsSetSourceLevelInput = Type.Object(
  {
    source: Type.String({
      maxLength: ROUTE_NAME_MAX,
      description: "The connector's server name, as `notifications__settings` reports it.",
    }),
    maxLevel: StringEnum(NOTIFICATION_LEVELS, {
      description:
        "The highest level this source's notifications may reach a route at. Levels above it " +
        "are clamped, so a route asking for them never fires.",
    }),
  },
  { required: ["source", "maxLevel"], additionalProperties: false },
);
export type NotificationsSetSourceLevelInput = Static<typeof NotificationsSetSourceLevelInput>;

export const NotificationsSettingsInput = Type.Object({}, { additionalProperties: false });
export type NotificationsSettingsInput = Static<typeof NotificationsSettingsInput>;

export const NotificationsSendTestInput = Type.Object(
  {
    routeId: Type.String({
      maxLength: ROUTE_NAME_MAX,
      description: "The route to test, by its id. Only this route is dispatched.",
    }),
  },
  { additionalProperties: false, required: ["routeId"] },
);
export type NotificationsSendTestInput = Static<typeof NotificationsSendTestInput>;

/**
 * What one test send did — the inbox item it created and where each of the
 * route's targets ended up.
 *
 * `matched: false` is the answer worth having and the reason this returns a
 * shape rather than a bare ok: a route whose minimum level is above its source's
 * ceiling writes no ledger row at all, which from the outside is
 * indistinguishable from a route that fired and delivered nothing.
 */
export const NotificationsSendTestOutput = Type.Object({
  /** `<source>:<eventId>` of the item written to the inbox. */
  notificationId: Type.String(),
  /** The source it was attributed to, and whose ceiling therefore applied. */
  source: Type.String(),
  /** The level the item was stored at, after the ceiling clamped it. */
  effectiveLevel: StringEnum(NOTIFICATION_LEVELS),
  /** Whether the route matched the test item at all. */
  matched: Type.Boolean(),
  /** Why not, when `matched` is false — operator-facing prose. */
  reason: Type.Optional(Type.String()),
  /** Each target's ledger row, as it stood when the dispatch returned. */
  deliveries: Type.Array(DeliveryRecord),
});
export type NotificationsSendTestOutput = Static<typeof NotificationsSendTestOutput>;

// -- Settings output ------------------------------------------------------

/** One connector that declares an outbox, and the ceiling it is held to. */
export const NotificationSourceView = Type.Object({
  /** The connector's server name — what the runtime stamps on an item's `source`. */
  source: Type.String(),
  /** Display name from the catalog, falling back to the server name. */
  label: Type.String(),
  /** What the connector says its outbox carries. Operator-facing prose. */
  description: Type.Optional(Type.String()),
  /** The effective ceiling: what an admin set, or {@link DEFAULT_SOURCE_MAX_LEVEL}. */
  maxLevel: StringEnum(NOTIFICATION_LEVELS),
  /** False while the source is still at the default — nobody has raised it. */
  configured: Type.Boolean(),
});
export type NotificationSourceView = Static<typeof NotificationSourceView>;

/**
 * Why a route is dormant, written by the runtime rather than by an admin.
 *
 * The one condition today is an author who has left the workspace: the
 * dispatch skips them, and without this the route would look healthy while
 * silently doing nothing. Cleared by the runtime when a later evaluation finds
 * the author is a member again — the same self-healing-on-re-add a scheduled
 * run gets — so it is a report, not a setting.
 */
export const NotificationRouteDisabled = Type.Object({
  /** One line an admin can act on. */
  reason: Type.String(),
  /**
   * ISO 8601 instant the runtime FIRST observed the condition since the note
   * was last cleared. Re-observing it does not move the timestamp: the note is
   * re-derived on every matching notification, and rewriting the operator
   * record each time would put it on the delivery path.
   */
  at: Type.String(),
});
export type NotificationRouteDisabled = Static<typeof NotificationRouteDisabled>;

/**
 * A stored route's match, as the settings read returns it: the same fields as
 * {@link NotificationRouteMatch}, open and without the write-time bounds, so a
 * route stored under an older bound still lists.
 */
const NotificationRouteMatchView = Type.Object({
  source: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  level: Type.Optional(StringEnum(NOTIFICATION_LEVELS)),
});

/**
 * A stored route's target, as the settings read returns it: the shapes of
 * {@link NotificationDeliverTarget}, open and without the write-time bounds.
 *
 * An `agent` target names its task as `task`.
 */
const NotificationDeliverTargetView = ObjectUnion([
  Type.Object({
    kind: Type.Literal("tool"),
    tool: Type.String(),
    input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }),
  Type.Object({
    kind: Type.Literal("agent"),
    task: Type.String(),
  }),
]);

/** One stored route, with the principal it dispatches under. */
export const NotificationRouteView = Type.Object({
  id: Type.String(),
  /** The admin who last wrote this route. Stamped server-side; never sent. */
  createdBy: Type.String(),
  match: NotificationRouteMatchView,
  deliver: Type.Array(NotificationDeliverTargetView),
  /** Present while the runtime is refusing to dispatch this route. */
  disabled: Type.Optional(NotificationRouteDisabled),
});
export type NotificationRouteView = Static<typeof NotificationRouteView>;

/**
 * Everything the workspace settings surface needs to render and validate the
 * notifications configuration, in one read. `set_source_level` and
 * `set_routes` return it too, re-read after the write.
 *
 * The pickers and the validator are fed from the same call deliberately: a
 * route the editor could offer but the handler would refuse is the drift this
 * shape exists to prevent.
 */
export const NotificationsSettingsOutput = Type.Object({
  sources: Type.Array(NotificationSourceView),
  routes: Type.Array(NotificationRouteView),
  /** Tool names a `kind: "tool"` target may name — this workspace's installed set. */
  deliverableTools: Type.Array(Type.String()),
  /**
   * Tasks the caller owns in this workspace, for a `kind: "agent"`
   * target, with whether each one is actually wakeable.
   *
   * A task without an event schedule can be named by a route and will
   * refuse every item it is sent, so the editor can say so at write time rather
   * than leaving an operator to find it in the ledger.
   */
  tasks: Type.Array(
    Type.Object({ id: Type.String(), name: Type.String(), eventScheduled: Type.Boolean() }),
  ),
  /** The placeholders a tool input may carry. */
  placeholders: Type.Array(Type.String()),
  /**
   * Whether a matching route's targets actually run. True for both kinds: a
   * tool target dispatches, and an agent target wakes the task it names.
   *
   * Kept as a field rather than dropped now that it is unconditionally true —
   * the editor reads it to decide what to say about a saved route, and a client
   * that has to know the answer from its own version is a client that gets it
   * wrong after a rollback.
   */
  routesExecuted: Type.Boolean(),
});
export type NotificationsSettingsOutput = Static<typeof NotificationsSettingsOutput>;
