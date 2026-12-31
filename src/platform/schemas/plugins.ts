import { type Static, Type } from "@sinclair/typebox";
import { StringEnum } from "./_shared.ts";
import { SkillLoading } from "./skills.ts";

// The plugin listing: `nb__manage_connectors` `list_plugins` (ADR-0068,
// ADR-0069 "Every listing says whose it is"). A client shows a plugin from these
// facts alone and needs no rule of its own to tell a personal plugin from a
// workspace one.

/** Whose plugin it is. A workspace plugin acts for every member; a person's acts only for them, where granted. */
export const PluginOwner = Type.Union([
  Type.Object({ kind: Type.Literal("workspace") }),
  Type.Object({ kind: Type.Literal("person") }),
]);
export type PluginOwner = Static<typeof PluginOwner>;

/**
 * The account a server's connection is signed in as: the display fields of the
 * identity its sign-in recorded. Never a token or any other credential.
 */
export const PluginAccount = Type.Object({
  email: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
});
export type PluginAccount = Static<typeof PluginAccount>;

/** A connection's status, the vocabulary `deriveConnectorStatus` decides. */
export const PluginServerStatus = StringEnum([
  "ready",
  "needs_setup",
  "not_connected",
  "needs_auth",
  "connecting",
  "failed",
  "starting",
] as const);
export type PluginServerStatus = Static<typeof PluginServerStatus>;

/** One server of a plugin: a connector, the connection to that server. */
export const PluginServer = Type.Object({
  /** The connector's server name: its tool namespace and the key every other `manage_connectors` action takes. */
  serverName: Type.String(),
  status: PluginServerStatus,
  /** Human-readable detail for `status`. */
  statusReason: Type.Optional(Type.String()),
  /** The signed-in account, or null when the connection records none (not connected, or API-key auth). */
  account: Type.Union([PluginAccount, Type.Null()]),
});
export type PluginServer = Static<typeof PluginServer>;

/**
 * A skill that comes with the plugin and reaches this workspace: one bound to
 * a connection of it, or an unbound one its installed-plugin record names
 * (ADR-0077). A bound skill is its connection's, so every plugin that has the
 * connection lists it.
 */
export const PluginSkill = Type.Object({
  name: Type.String(),
  description: Type.Optional(Type.String()),
  /**
   * - `overlay`: a managed skill bound to one of the plugin's servers,
   *   delivered on that server's first tool call.
   * - `published`: a skill one of its servers publishes.
   * - `unbound`: a managed skill bound to no server. It loads as its owner's
   *   skills do, under the name in `loadsAs` (`plugin:<address>:<name>`).
   */
  kind: StringEnum(["overlay", "published", "unbound"] as const),
  /** The server the skill is bound to. Absent for an `unbound` skill. */
  serverName: Type.Optional(Type.String()),
  // The fields below are an `unbound` skill's, read from its file in its
  // owner's skill pool: what `skills__list` reports of it, so a client shows
  // when it loads and reads it without a second listing or a rule of its own.
  // `loading` is absent for a person's skill whose plugin is off here.
  // All are absent for a bound skill (`list_bound_skills` and
  // `read_bound_skill` have those) and for one whose file is not in the pool.
  /** What `skills__read` takes to read it: the `id` `skills__list` gives it. */
  id: Type.Optional(Type.String()),
  /** The name it loads under, as the skill catalog and `nb__use_skill` name it. */
  loadsAs: Type.Optional(Type.String()),
  /** How it reaches the model, by the rule every skill listing uses. */
  loading: Type.Optional(SkillLoading),
  /** The tool patterns it names, when it has any. */
  toolAffinity: Type.Optional(Type.Array(Type.String())),
  /** The phrases that load it, when it has any. */
  triggers: Type.Optional(Type.Array(Type.String())),
});
export type PluginSkill = Static<typeof PluginSkill>;

/** A view one of the plugin's servers places in the shell's sidebar. */
export const PluginApp = Type.Object({
  label: Type.String(),
  /** The server that places the view. */
  serverName: Type.String(),
  /** The `ui://` resource the view renders. */
  resourceUri: Type.String(),
  /** The view's route, opened at `/w/<workspace>/app/<route>`, when it declares one. */
  route: Type.Optional(Type.String()),
});
export type PluginApp = Static<typeof PluginApp>;

export const Plugin = Type.Object({
  /** Unique within the listing and stable across calls. Opaque: read `owner` and `servers`, never parse it. */
  id: Type.String(),
  displayName: Type.String(),
  /** What the plugin does, in a line: its catalog entry's description, when it has one. */
  description: Type.Optional(Type.String()),
  iconUrl: Type.Optional(Type.String()),
  owner: PluginOwner,
  /**
   * Whether the plugin acts in the requested workspace. Always true for a
   * workspace plugin; for a person's plugin, whether its owner granted every
   * connection it has here, or the plugin itself when it has none.
   */
  granted: Type.Boolean(),
  /** Its connections here. None for a plugin that brings only skills. */
  servers: Type.Array(PluginServer),
  /**
   * The plugin's skills. For a person's plugin: an unbound one loads only where
   * the plugin is granted, and is listed without `loading` where it is not,
   * and a bound (`overlay`) one is delivered by its connection's tools, so it
   * is listed only where that connection is granted. A person's skills reach
   * their owner's runs alone.
   */
  skills: Type.Array(PluginSkill),
  apps: Type.Array(PluginApp),
  /**
   * True when a `required` catalog puts it in every workspace (ADR-0076): no
   * person can uninstall it, and it goes only when its catalog drops it.
   */
  required: Type.Optional(Type.Boolean()),
  /**
   * True when the catalog it was installed from no longer lists it, or is no
   * longer configured. It stays installed until someone removes it; it cannot
   * be updated. Absent while its catalog cannot be read.
   */
  noLongerOffered: Type.Optional(Type.Boolean()),
  /**
   * True when its catalog lists it at a digest other than the installed one
   * (ADR-0077, "Updates"). What it runs, its placements, delivery offers and
   * every other field of its servers' records stay as installed until
   * `manage_connectors` `update_plugin` applies it. Absent while its catalog
   * cannot be read.
   */
  updateAvailable: Type.Optional(Type.Boolean()),
  /**
   * The catalog item it was installed from, `name@catalog`: what
   * `update_plugin` and `uninstall` take. Absent for a connector no catalog
   * install recorded.
   */
  address: Type.Optional(Type.String()),
});
export type Plugin = Static<typeof Plugin>;

export const PluginsListOutput = Type.Object({
  /** The workspace the listing is for. */
  wsId: Type.String(),
  plugins: Type.Array(Plugin),
});
export type PluginsListOutput = Static<typeof PluginsListOutput>;

/**
 * `nb__request_plugin`: a model asks the caller to turn on one of their own
 * plugins in the workspace its run is in (ADR-0070).
 */
export const RequestPluginInput = Type.Object(
  {
    plugin: Type.String({
      minLength: 1,
      description:
        "The exact name of one of the person's own plugins that nb__search lists as not turned on in this workspace.",
    }),
  },
  { required: ["plugin"], additionalProperties: false },
);
export type RequestPluginInput = Static<typeof RequestPluginInput>;

/**
 * A model's request to use one of the caller's own plugins in the workspace
 * its run is in (`nb__request_plugin`, ADR-0069 "Only the owner grants"). The
 * request writes nothing: a first-party client shows it to the plugin's owner,
 * and only their answer there writes the grant.
 */
export const PluginRequest = Type.Object({
  /** The plugin's server: the name `grant_connector` takes. */
  serverName: Type.String(),
  displayName: Type.String(),
  /** The account the plugin acts as, or null when its sign-in recorded none. */
  account: Type.Union([PluginAccount, Type.Null()]),
  /** The workspace the plugin would act in: the run's own. */
  wsId: Type.String(),
  workspaceName: Type.String(),
});
export type PluginRequest = Static<typeof PluginRequest>;

export const PluginRequestOutput = Type.Object({
  pluginRequest: PluginRequest,
});
export type PluginRequestOutput = Static<typeof PluginRequestOutput>;

/**
 * The person's answer to a plugin request, set by the client on the message
 * that tells the agent the answer (ADR-0070). The message's text is what the
 * agent reads; this lets a client show the message as the answer it is rather
 * than as something the person typed. It grants nothing.
 */
export const PluginRequestAnswer = Type.Object({
  /** The plugin's server, as the request named it. */
  serverName: Type.String(),
  // Union of literals, not StringEnum: this rides the chat request body, which
  // the REST handler checks with TypeBox `Value.Check` (see `_shared.ts`).
  answer: Type.Union([Type.Literal("use"), Type.Literal("not_now")]),
});
export type PluginRequestAnswer = Static<typeof PluginRequestAnswer>;
