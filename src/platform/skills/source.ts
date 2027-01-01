/**
 * Skills platform source — in-process MCP server.
 *
 * Owns Layer 3 (cross-connector agent orchestration) skill visibility and
 * mutation, plus a single Layer 1 vendored resource: the platform-authored
 * guide for writing good skills.
 *
 * Tools surfaced (read-only):
 *   skills__list           — enumerate skills with scope/layer/status filters
 *   skills__read           — fetch one skill's body + manifest by id
 *   skills__loading_log    — replay the skill-load ledger (every channel)
 *
 * Catalog activation (`nb__use_skill`) is defined here too — it shares this
 * file's resolution and delivery machinery — but registers on the system-tools
 * source so it is kernel-direct. See {@link createUseSkillToolDef}.
 *
 * Resource surfaced:
 *   skill://skills/authoring-guide — Layer 1 vendored markdown
 *
 * Mutation tools (create/update/history/restore/delete/set_status/set_here) and the
 * per-conversation mute (activate/deactivate) register here too.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { isToolEnabled, type ResolvedFeatures } from "../../config/features.ts";
import type { ConversationEvent } from "../../conversation/types.ts";
import { collectDeliveredSkillNames } from "../../history/event-reconstructor.ts";
import { clearSkillOffs, setSkillOnIn, skillsOffIn } from "../../identity/skills-off-store.ts";
import { ORG_ADMIN_ROLES } from "../../identity/types.ts";
import { log } from "../../observability/log.ts";
import type { RequirementCases } from "../../permissions/kernel-requirement.ts";
import { formatActivatedSkillBlock } from "../../prompt/containment.ts";
import { textContent } from "../../run/content-helpers.ts";
import {
  type EventSink,
  SKILL_ACTIVATED_META_KEY,
  SKILL_SUPPRESSION_META_KEY,
  type ToolResult,
} from "../../run/types.ts";
import { getRequestContext } from "../../runtime/request-context.ts";
import type { Runtime } from "../../runtime/runtime.ts";
import {
  type AbsorbedManifestFields,
  absorbFrontmatter,
} from "../../skills/authored-frontmatter.ts";
import {
  projectSkillLoads,
  type SkillLoadedBy,
  type SkillLoadRow,
} from "../../skills/load-ledger.ts";
import { parseSkillContent, parseSkillFile, readSkillMtime } from "../../skills/loader.ts";
import {
  type LoadingSignals,
  resolveLoadingMechanism,
  type SkillLoadingMechanism,
} from "../../skills/loading.ts";
import {
  isManagedSkillPath,
  managedSkillPlugin,
  managedSkillRoots,
} from "../../skills/managed-skills.ts";
import {
  DEFAULT_LOADING_STRATEGY,
  DEFAULT_SKILL_PRIORITY,
  SKILL_NAME_PATTERN,
} from "../../skills/schemas/skill-manifest.ts";
import { toolMatches } from "../../skills/select.ts";
import { approxTokens } from "../../skills/tokens.ts";
import {
  MAX_SKILL_BODY_CHARS,
  skillBodyChars,
  truncateMarkdownToBudget,
} from "../../skills/truncate.ts";
import type { Skill, SkillManifest } from "../../skills/types.ts";
import { validateSkill } from "../../skills/validator.ts";
import {
  isSnapshotPath,
  listSkillVersions,
  readSkillVersionRaw,
  snapshotSkillVersion,
} from "../../skills/versions.ts";
import {
  deleteSkill,
  mergeSkillBody,
  readSkill,
  type SkillBodyMode,
  updateSkill,
  writeSkill,
} from "../../skills/writer.ts";
import {
  defineKernelApp,
  type KernelTool,
  READ_ONLY,
  type ToolErrorResult,
  type TypedToolResult,
  typedTool,
} from "../../tools/in-process-app.ts";
import type { McpSource } from "../../tools/mcp-source.ts";
import { WORKSPACE_OPTIONAL_META } from "../../tools/workspace-optional.ts";
import { splitInnerToolName } from "../../util/tool-name.ts";
import { canWriteWorkspaceScoped } from "../../workspace/authz.ts";
import type { SkillDetail, SkillLoading, SkillSummary } from "../schemas/skills.ts";
import {
  SkillPriority,
  SkillsActivateInput,
  SkillsActivationOutput,
  SkillsCopyInput,
  SkillsCopyOutput,
  SkillsCreateInput,
  SkillsDeactivateInput,
  SkillsDeleteInput,
  SkillsDeleteOutput,
  SkillsHistoryInput,
  SkillsHistoryOutput,
  SkillsListInput,
  SkillsListOutput,
  SkillsLoadingLogInput,
  SkillsLoadingLogOutput,
  SkillsReadInput,
  SkillsReadOutput,
  SkillsRestoreInput,
  SkillsRestoreOutput,
  SkillsSetHereInput,
  SkillsSetHereOutput,
  SkillsSetStatusInput,
  SkillsUpdateInput,
  SkillsUseOutput,
  SkillsWriteOutput,
  UseSkillInput,
} from "../schemas/skills.ts";

// ── Source name ──────────────────────────────────────────────────────────

/** Source name — keep stable; tools surface as `skills__list`, etc. */
export const SKILLS_SOURCE_NAME = "skills";

// ── Constants ────────────────────────────────────────────────────────────

const SKILL_URI_PREFIX = "skill://";
const AUTHORING_GUIDE_URI = "skill://skills/authoring-guide";

// ── Tool descriptions (description-as-policy) ────────────────────────────

const SKILLS_LIST_DESCRIPTION =
  "List Layer 3 skills (cross-connector agent orchestration content) and Layer 1 vendored connector skills. " +
  "Filter by `scope` (org | workspace | user | provided), `layer` (1 | 3), `loading_strategy` (always | dynamic), " +
  "`tool_affinity` (a tool name; returns skills whose `tool-affinity` glob matches it), " +
  "`status` (active | disabled), or `modified_since` (ISO 8601). " +
  "Unfiltered, a name in several tiers lists once, the one conversations load (user over workspace over org); " +
  "a `scope` filter lists that tier whole. " +
  "With `scope: user` in a workspace, each of your skills reports `onHere`: false when you turned it off there. " +
  "Returns id, name, layer, scope, status, token count, and source metadata for each skill. " +
  "Use this to answer 'what skills do I have?' or 'what's available for the active tool set?'";

const SKILLS_READ_DESCRIPTION =
  "Read one skill by id. The `id` is either a filesystem path (returned by `skills__list`) " +
  "or a connector skill:// URI. Returns the full markdown body plus parsed manifest fields (name, " +
  "description, loading_strategy, priority, scope, layer, tool_affinity, triggers, status). " +
  "Always call `skills__list` first to discover ids — bare names and scope-prefixed forms " +
  "(e.g. `org/foo`) are NOT valid input.";

const SKILLS_LOADING_LOG_DESCRIPTION =
  "Replay the skill-load ledger from conversation logs — every channel a skill can reach the " +
  "model through, not just the ones composed into the system prompt. Returns one row per skill " +
  "load: timestamp, conversation id, run id, skill, `loaded_by` channel, tokens, and scope. " +
  "Filter by `conversation_id`, `skill` (name or id), `loaded_by`, and a `since`/`until` ISO 8601 " +
  "window. Use to audit which skills fired across a window of activity, to compare how often a " +
  "skill is loaded by model activation versus by tool use, or to debug why a particular skill " +
  "did or did not load.";

const SKILLS_CREATE_DESCRIPTION =
  "Create a Layer 3 skill at the given scope (`org`, `workspace`, or `user`). Writes a " +
  "markdown file with YAML frontmatter — `manifest` becomes the frontmatter, `body` is the " +
  "markdown below it. **Confirm with the user before creating org- or workspace-scope " +
  "skills** — they affect every conversation in that scope. Save it on request (no " +
  "`loading-strategy: always`, `tool-affinity` or `triggers`): the catalog lists it and you " +
  "load it when the job needs it. A skill that would load on its own is refused here; the user " +
  "adds the trigger or tool-affinity in Skills settings, so give them the one you would use. " +
  "Returns the new skill's id (filesystem path).";

const SKILLS_UPDATE_DESCRIPTION =
  "Update an existing Layer 3 skill. The `id` is the filesystem path returned by `skills__list` " +
  "(call that first — bare names and scope-prefixed forms are NOT valid). Provide a partial " +
  "`manifest` patch (any subset of the create-shape fields) and/or a `body`. A field you omit " +
  "keeps its value; `null` clears one (`description` cannot be cleared). When you pass a " +
  "`body` you MUST also pass `body_mode`: `append` adds it to the skill (use this to add a " +
  "rule — it keeps everything already there), `replace` overwrites the whole body. Snapshots " +
  "the current version to `_versions/` first; `skills__history` lists those snapshots and " +
  "`skills__restore` puts one back. Connector (Layer 1) skills are not editable, nor is a " +
  "plugin's managed skill: copy that with `skills__copy` and edit the copy. A change that " +
  "leaves a skill loading on its own (`always`, `tool-affinity` or `triggers`: setting one, or " +
  "editing a skill that already has one) is refused: the user makes it in Skills settings.";

// Tool input schemas live in `./schemas/skills.ts` — see the catalog at
// `./schemas/catalog.ts`. The LLM-facing create/update input is a SUBSET of the
// canonical manifest: `name`, `description`, `allowed-tools`, and the authorable
// NimbleBrain fields (`loading-strategy`, `priority`, `tool-affinity`,
// `triggers`). `provenance`, `scope` and `status` are NOT authorable — the
// writer stamps `provenance`, the loader stamps `scope` from the directory
// tier, and `status` is the durable off switch that only the internal
// `set_status` writes.

const SKILLS_HISTORY_DESCRIPTION =
  "List the saved snapshots of a skill, newest first. Every `update`, `delete`, and `restore` " +
  "snapshots the file first, so this is the undo history. Returns version ids to pass to " +
  "`skills__read` (`version`) to inspect one, or `skills__restore` to put one back.";

const SKILLS_RESTORE_DESCRIPTION =
  "Restore a skill's body and manifest from a snapshot listed by `skills__history`. The current " +
  "version is snapshotted first, so a restore is itself undoable. Use this to recover content " +
  'an over-broad `body_mode: "replace"` discarded. Restoring a version that loads on its own ' +
  "(`always`, `tool-affinity` or `triggers`) is refused, as on `skills__update`.";

const SKILLS_DELETE_DESCRIPTION =
  "Delete a Layer 3 skill. The `id` is the filesystem path returned by `skills__list`. " +
  "Snapshots to `_versions/` before removing the live file. Confirm with the user before " +
  "deleting org- or workspace-scope skills. Connector (Layer 1) skills cannot be deleted via " +
  "the platform — those ship with the connector.";

const SKILLS_COPY_DESCRIPTION =
  "Copy a skill you can read into an editable personal (user-scope) skill. The `id` is the " +
  "filesystem path returned by `skills__list`. Use it for a plugin's managed skill, which is " +
  "read-only: the plugin replaces it on update and removes it on uninstall, while the copy is " +
  "yours and no plugin touches it (nor does it receive the plugin's updates). `name` defaults " +
  "to the original's file name; a personal skill of that name already existing is refused. A " +
  "copy that would load on its own (`always`, `tool-affinity` or `triggers`) is refused: the " +
  "user makes it in Skills settings.";

const SKILLS_SET_STATUS_DESCRIPTION =
  "Durably enable or disable a skill by writing `status` to its frontmatter. INTERNAL: the Skills " +
  "settings page invokes this by name; the model never sees it. The blast radius is why — a " +
  "user-scope skill's file is read by every conversation that user has, in every workspace, so " +
  "flipping it is a decision for a human looking at the surface that shows what they are changing. " +
  "The agent's `activate`/`deactivate` mute for one conversation instead.";

const SKILLS_SET_HERE_DESCRIPTION =
  "Turn one of your own (`user`-scope) skills on or off in THIS workspace. INTERNAL: the " +
  "Plugins page invokes this by name; the model never sees it. Your own skills apply in every " +
  "workspace you are in unless you turn one off in a workspace. The setting is yours, stored " +
  "on your own record: other members never see it, and other workspaces are unaffected. " +
  "While yours is off here, a workspace or org skill with the same name applies instead. " +
  "Workspace and org skills are not changed here.";

const SKILLS_ACTIVATE_DESCRIPTION =
  "Un-mute a skill previously muted with `deactivate` in this conversation, so it composes again " +
  "from the next turn. Scope is this conversation only. This does NOT load a skill on demand — for " +
  "that use `nb__use_skill`, which delivers the body immediately.";

const USE_SKILL_DESCRIPTION =
  "When a task matches a skill in the Skill Catalog, load it before starting the task it " +
  "covers: pass its `name` exactly as listed, and its guidance comes back in the result.";

const SKILLS_DEACTIVATE_DESCRIPTION =
  "Mute a skill for THIS CONVERSATION — it stops composing into your context from the next turn. " +
  "Scope is this conversation only: nothing is written to the skill, and the user's other chats and " +
  "workspaces are unaffected. Undo with `activate`. Use when a skill is not relevant to the task at " +
  "hand. To turn a skill off permanently the user does it in Skills settings — you cannot, and " +
  "should say so rather than muting and calling it done.";

// ── Source factory ───────────────────────────────────────────────────────

/**
 * Create the skills platform source.
 *
 * The `eventSink` carries the mutation tools' `skill.created` /
 * `skill.updated` / `skill.deleted` run events.
 */
/**
 * Skills tools that stay reachable inside an unattended run: the read-only
 * half. Everything else in the namespace — the authoring tools, and any tool
 * added to it later — is barred, so the boundary fails CLOSED as the surface
 * grows (an allowlist, not a denylist).
 *
 * A skill is durable, cross-conversation guidance the runtime composes into a
 * prompt on its own: `loading_strategy: always` reaches every later turn, and
 * tool affinity reaches every turn that touches the matching tools. A task run
 * fires as its owner with no human present to confirm, and routinely ingests
 * untrusted content (email, web pages, tickets). A write from inside one would
 * put attacker-authored text into future interactive sessions with nothing
 * standing between them — a foothold that outlives the run and then loads
 * itself.
 *
 * Reads stay open deliberately. A task that audits the catalog and
 * reports what it found — stale skills, overlapping guidance, a recommendation
 * to retire one — is useful and changes nothing; it hands its conclusions to a
 * human who makes the change from an interactive session.
 */
const SKILLS_TASK_SAFE_TOOLS: ReadonlySet<string> = new Set([
  "list",
  "read",
  "history",
  "loading_log",
]);

/**
 * Whether a `skills__*` wire name is barred from an unattended run.
 *
 * Two layers read this one predicate, the same split the contract markings
 * (`unattended: "refused"`) get. Surfacing subtraction in
 * `executeTask` keeps the model from being shown a tool it cannot call.
 * {@link createSkillsSource} refuses them at dispatch, so the wall holds
 * regardless of what was surfaced. Surfacing is the courtesy; the source is the
 * boundary.
 *
 * The surfacing site gates on `RequestContext.unattended` itself; this
 * predicate answers only "is this name in the barred half", so a caller on a
 * path that also serves interactive chat must gate it.
 *
 * Names outside the namespace are not this policy's business and return false.
 */
export function isTaskForbiddenSkillTool(wireName: string): boolean {
  const { sourcePrefix, bareToolName, hasSeparator } = splitInnerToolName(wireName);
  // `hasSeparator` is load-bearing, not decoration: without it a bare `skills`
  // (no source segment) reports `sourcePrefix === "skills"` with the whole name
  // as the tool, and would be barred as an unrecognised mutation. A name with
  // no source segment is not in this namespace and is not this policy's
  // business.
  if (!hasSeparator || sourcePrefix !== SKILLS_SOURCE_NAME) return false;
  // Anything else in the namespace is forbidden, including a malformed
  // `skills__` whose tool segment is empty — the allowlist fails closed on a
  // name it does not recognise, which is the point of spelling it this way.
  return !SKILLS_TASK_SAFE_TOOLS.has(bareToolName);
}

/**
 * What reading a skill needs, by the tier its file sits in. A plugin's managed
 * skill reads under the tier that holds it.
 */
export const SKILL_READ_REQUIRES = {
  org: "caller",
  workspace: "seat",
  user: "caller",
  provided: "caller",
} as const satisfies RequirementCases;

/**
 * What reading a skill's saved versions needs, by tier. A connector's vendored
 * skill and a plugin's managed one keep no versions to read.
 */
export const SKILL_HISTORY_REQUIRES = {
  org: "caller",
  workspace: "seat",
  user: "caller",
  provided: "nobody",
  managed: "nobody",
} as const satisfies RequirementCases;

/**
 * What writing a skill needs, by tier. A connector's vendored skill and a
 * plugin's managed one are not the caller's to change.
 */
export const SKILL_WRITE_REQUIRES = {
  org: "org-admin",
  workspace: "workspace:manage",
  user: "caller",
  provided: "nobody",
  managed: "nobody",
} as const satisfies RequirementCases;

export function createSkillsSource(
  runtime: Runtime,
  eventSink: EventSink,
  features?: ResolvedFeatures,
): McpSource {
  // Layer 1 vendored guide lives next to the loader's `builtin/` directory.
  // Read at handler time (not module init) so the file can be replaced
  // without a process restart.
  const authoringGuidePath = join(
    import.meta.dirname ?? __dirname,
    "../../skills/builtin/authoring-guide.md",
  );

  const tools: KernelTool[] = [
    typedTool({
      name: "list",
      requires: "caller",
      annotations: READ_ONLY,
      description: SKILLS_LIST_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsListInput,
      outputSchema: SkillsListOutput,
      handler: async (input) => {
        try {
          const list = await listSkills(runtime, authoringGuidePath, input);
          return {
            content: textContent(summarizeList(list)),
            structuredContent: { skills: list },
            isError: false,
          };
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "read",
      requires: SKILL_READ_REQUIRES,
      annotations: READ_ONLY,
      description: SKILLS_READ_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsReadInput,
      outputSchema: SkillsReadOutput,
      handler: async (input) => {
        try {
          return await readSkillHandler(runtime, authoringGuidePath, input);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "loading_log",
      requires: "seat",
      annotations: READ_ONLY,
      description: SKILLS_LOADING_LOG_DESCRIPTION,
      inputSchema: SkillsLoadingLogInput,
      outputSchema: SkillsLoadingLogOutput,
      handler: async (input) => {
        try {
          const loads = await loadingLog(runtime, input);
          return {
            content: textContent(summarizeLog(loads)),
            structuredContent: { loads },
            isError: false,
          };
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "create",
      requires: SKILL_WRITE_REQUIRES,
      description: SKILLS_CREATE_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsCreateInput,
      outputSchema: SkillsWriteOutput,
      handler: async (input) => {
        try {
          return await createSkill(runtime, input, eventSink);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "update",
      requires: SKILL_WRITE_REQUIRES,
      description: SKILLS_UPDATE_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsUpdateInput,
      outputSchema: SkillsWriteOutput,
      handler: async (input) => {
        try {
          return await updateSkillHandler(runtime, input, eventSink, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "history",
      requires: SKILL_HISTORY_REQUIRES,
      annotations: READ_ONLY,
      description: SKILLS_HISTORY_DESCRIPTION,
      inputSchema: SkillsHistoryInput,
      outputSchema: SkillsHistoryOutput,
      handler: async (input) => {
        try {
          return await historySkillHandler(runtime, input, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "restore",
      requires: SKILL_WRITE_REQUIRES,
      description: SKILLS_RESTORE_DESCRIPTION,
      inputSchema: SkillsRestoreInput,
      outputSchema: SkillsRestoreOutput,
      handler: async (input) => {
        try {
          return await restoreSkillHandler(runtime, input, eventSink, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "delete",
      requires: SKILL_WRITE_REQUIRES,
      description: SKILLS_DELETE_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsDeleteInput,
      outputSchema: SkillsDeleteOutput,
      handler: async (input) => {
        try {
          return await deleteSkillHandler(runtime, input, eventSink, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "copy",
      requires: SKILL_READ_REQUIRES,
      description: SKILLS_COPY_DESCRIPTION,
      meta: { ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsCopyInput,
      outputSchema: SkillsCopyOutput,
      handler: async (input) => {
        try {
          return await copySkillHandler(runtime, input, eventSink, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "set_status",
      requires: SKILL_WRITE_REQUIRES,
      description: SKILLS_SET_STATUS_DESCRIPTION,
      meta: { ui: { visibility: ["app"] }, ...WORKSPACE_OPTIONAL_META },
      inputSchema: SkillsSetStatusInput,
      outputSchema: SkillsWriteOutput,
      handler: async (input) => {
        try {
          const status = input.status === "disabled" ? "disabled" : "active";
          return await updateSkillHandler(
            runtime,
            { id: input.id, manifest: { status } },
            eventSink,
            authoringGuidePath,
            { allowStatus: true },
          );
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "set_here",
      requires: "seat",
      description: SKILLS_SET_HERE_DESCRIPTION,
      meta: { ui: { visibility: ["app"] } },
      inputSchema: SkillsSetHereInput,
      outputSchema: SkillsSetHereOutput,
      handler: async (input) => {
        try {
          return await setHereHandler(runtime, input, authoringGuidePath);
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "activate",
      requires: "seat",
      description: SKILLS_ACTIVATE_DESCRIPTION,
      inputSchema: SkillsActivateInput,
      outputSchema: SkillsActivationOutput,
      handler: async (input) => {
        try {
          return await setStatusHandler(runtime, input, "active");
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
    typedTool({
      name: "deactivate",
      requires: "seat",
      description: SKILLS_DEACTIVATE_DESCRIPTION,
      inputSchema: SkillsDeactivateInput,
      outputSchema: SkillsActivationOutput,
      handler: async (input) => {
        try {
          return await setStatusHandler(runtime, input, "disabled");
        } catch (err) {
          return errorResult(err);
        }
      },
    }),
  ];

  // A feature-disabled tool is never BUILT. That is the enforcement — no
  // listing has to hide it and no door has to refuse it, which is what
  // `src/config/privilege.ts` relies on when it skips confirmation for a
  // disabled tool. `createSystemTools` gates `nb__*` at the same point.
  //
  // `FEATURE_TOOL_MAP` keys on the WIRE name and these defs carry the bare one,
  // so qualify before asking. Bare `create` / `delete` are deliberately absent
  // from that map: they are too generic to gate globally, since any connector may
  // name a tool `create`.
  //
  // No `features` means no filtering, matching `createSystemTools`. The
  // production path always passes them; the parameter is optional for unit
  // fixtures that build this source against a stub runtime.
  //
  // Ordered BEFORE the wall on purpose, and the two must stay composed: these
  // are independent controls answering different questions (does the operator
  // allow this tool to exist / may an unattended run call it), so the wall
  // wraps whatever survives this filter. Applying either one INSTEAD of the
  // other at the `tools:` argument below is the failure mode this ordering
  // removes — and it is not one the suite would catch, because a `features`
  // branch is only taken in production (unit fixtures omit the parameter).
  const enabled: KernelTool[] = features
    ? tools.filter((t) => isToolEnabled(`${SKILLS_SOURCE_NAME}__${t.name}`, features))
    : tools;

  // Unattended-run wall. Enforced HERE, wrapping the assembled tool list,
  // because this is the single dispatch point every caller funnels through.
  // `unattended` rides the ambient request context (set by `executeTask`,
  // preserved across the per-call restamp), so the wall does not depend on
  // which router dispatched the call, or on the tool ever having been surfaced
  // to the model.
  const walled: KernelTool[] = enabled.map((tool) =>
    SKILLS_TASK_SAFE_TOOLS.has(tool.name)
      ? tool
      : {
          ...tool,
          handler: async (input: Record<string, unknown>): Promise<ToolResult> => {
            if (getRequestContext()?.unattended) {
              return errorResult(
                new Error(
                  `Tool "${SKILLS_SOURCE_NAME}__${tool.name}" is not available inside an ` +
                    "unattended task run. A skill is durable guidance that loads " +
                    "itself into later conversations, and there is no one present to " +
                    "confirm the change. Read and report from the run; write the skill " +
                    "from an interactive session.",
                ),
              );
            }
            return tool.handler(input);
          },
        },
  );

  // Layer 1 vendored authoring guide. Callback-form `text` so the file is
  // re-read on every `resources/read`.
  const resources = new Map<string, { text: () => Promise<string>; mimeType: string }>([
    [
      AUTHORING_GUIDE_URI,
      {
        mimeType: "text/markdown",
        text: async () => {
          if (existsSync(authoringGuidePath)) {
            return readFileSync(authoringGuidePath, "utf-8");
          }
          return "# Authoring Guide\n\n(content pending)\n";
        },
      },
    ],
  ]);

  return defineKernelApp(
    {
      name: SKILLS_SOURCE_NAME,
      version: "1.0.0",
      tools: walled,
      resources,
    },
    eventSink,
  );
}

// ── Internal handler logic ───────────────────────────────────────────────

// Local aliases for the canonical output shapes from `schemas/skills.ts`.
// Server and web both import from there — this alias just keeps the
// historical local name in this file's body so the diff stays small.
type ListedSkill = SkillSummary;
type ReadResult = SkillDetail;

function skillToListed(skill: Skill): ListedSkill {
  const m = skill.manifest;
  const path = skill.sourcePath || undefined;
  const id = path || `skill-in-memory:${m.name}`;
  const mechanism = resolveLoadingMechanism(m);
  return {
    id,
    name: m.name,
    layer: 3,
    scope: m.scope ?? "org",
    status: m.status,
    tokens: approxTokens(skill.body),
    source: path ? { path } : {},
    ...(m.description ? { description: m.description } : {}),
    ...(path ? { modifiedAt: readSkillMtime(path) } : {}),
    loadingStrategy: m.loadingStrategy,
    ...(m.toolAffinity && m.toolAffinity.length > 0 ? { toolAffinity: m.toolAffinity } : {}),
    ...(m.triggers && m.triggers.length > 0 ? { triggers: m.triggers } : {}),
    priority: m.priority,
    loading: { mechanism },
  };
}

/**
 * Best-effort workspace + user resolution from the runtime. Falls back to
 * platform-only when the runtime has no workspace context (e.g. tool called
 * outside an active conversation).
 */
function resolveCallContext(runtime: Runtime): { wsId: string | null; userId: string | null } {
  let wsId: string | null = null;
  try {
    wsId = runtime.requireWorkspaceId();
  } catch {
    wsId = null;
  }
  const identity = runtime.getCurrentIdentity();
  const userId = identity?.id ?? null;
  return { wsId, userId };
}

async function listSkills(
  runtime: Runtime,
  authoringGuidePath: string,
  filter: SkillsListInput,
): Promise<ListedSkill[]> {
  const out: ListedSkill[] = [];
  const includeLayer3 = filter.layer === undefined || filter.layer === 3;
  const includeLayer1 = filter.layer === undefined || filter.layer === 1;

  // Layer 3: discovered via the runtime's per-conversation overlay: org,
  // the request's workspace when it names one, and the caller's own.
  //
  // Skills surfaced as Layer 1 resources (today: the vendored authoring
  // guide) are filtered out here so they don't appear twice — once via
  // their file path through the contextSkills pool and again as a Layer 1
  // entry below.
  const layer1SourcePaths = new Set<string>([resolve(authoringGuidePath)]);
  if (includeLayer3) {
    const offHere = offHereForCaller(runtime);
    for (const skill of loadListedTiers(runtime, filter.scope)) {
      if (!isListableLayer3Skill(skill, layer1SourcePaths)) continue;
      const listed = skillToListed(skill);
      if (offHere && listed.scope === "user") listed.onHere = !offHere.has(listed.name);
      out.push(listed);
    }
  }

  // Layer 1: vendored connector resources. Only the platform-authored
  // authoring guide (`skill://skills/authoring-guide`) is surfaced, so the
  // catalog is static and small.
  if (includeLayer1) {
    const entry = buildAuthoringGuideEntry(authoringGuidePath);
    if (entry) out.push(entry);
  }

  // Apply scalar filters
  return out.filter((s) => matchesListFilters(s, filter));
}

/**
 * The Layer 3 skills `skills__list` draws from. A scope filter lists that tier
 * whole: the overlay merges by name with user > workspace > org precedence, so
 * loading only the tiers at or below the one asked for keeps a skill that a
 * higher tier shadows. For the same reason the `user` tier keeps the skills
 * its owner turned off in this workspace (each reports `onHere: false`), while
 * an unfiltered listing shows what conversations here load, which they don't.
 */
function loadListedTiers(runtime: Runtime, scope: SkillsListInput["scope"]): Skill[] {
  const { wsId, userId } = resolveCallContext(runtime);
  if (scope === "org") return runtime.loadConversationSkills(null, null);
  if (scope === "workspace") return runtime.loadConversationSkills(wsId, null);
  return runtime.loadConversationSkills(wsId, userId, { keepOffHere: scope === "user" });
}

/**
 * The caller's own skills turned off in the request's workspace, or `null`
 * when the request names no workspace or caller (no `onHere` to report).
 */
function offHereForCaller(runtime: Runtime): Set<string> | null {
  const { wsId, userId } = resolveCallContext(runtime);
  if (!wsId || !userId) return null;
  return skillsOffIn(runtime.getWorkDir(), userId, wsId);
}

/**
 * True when a Layer 3 skill belongs in `skills__list`: not a Layer 1 resource
 * that would double-list, and not a connector-skill overlay.
 */
function isListableLayer3Skill(skill: Skill, layer1SourcePaths: Set<string>): boolean {
  // Skills surfaced as Layer 1 resources (today: the vendored authoring
  // guide) are filtered out here so they don't appear twice — once via
  // their file path through the contextSkills pool and again as a Layer 1
  // entry.
  if (skill.sourcePath && layer1SourcePaths.has(resolve(skill.sourcePath))) return false;
  // Connector-skill overlays are surface-once-into-history candidates,
  // not authored skills — they live in a separate `connector-skills/` store
  // that `loadConversationSkills` never reads. Filter on the provenance
  // origin as defense-in-depth so an overlay can never leak into the
  // authored-skill listing even if a future change merges the pools.
  if (skill.manifest.provenance?.origin === "connector") return false;
  return true;
}

/**
 * Build the Layer 1 list entry for the vendored authoring guide, or null when
 * the guide file is absent or unparseable.
 */
function buildAuthoringGuideEntry(authoringGuidePath: string): ListedSkill | null {
  if (!existsSync(authoringGuidePath)) return null;
  const skill = parseSkillFile(authoringGuidePath);
  if (!skill) return null;
  const tokens = approxTokens(skill.body);
  const mechanism = resolveLoadingMechanism(skill.manifest);
  return {
    id: AUTHORING_GUIDE_URI,
    name: skill.manifest.name,
    layer: 1,
    scope: "provided",
    status: skill.manifest.status,
    tokens,
    source: { uri: AUTHORING_GUIDE_URI, path: authoringGuidePath, connector: "nb__skills" },
    ...(skill.manifest.description ? { description: skill.manifest.description } : {}),
    modifiedAt: readSkillMtime(authoringGuidePath),
    loadingStrategy: skill.manifest.loadingStrategy,
    ...(skill.manifest.toolAffinity && skill.manifest.toolAffinity.length > 0
      ? { toolAffinity: skill.manifest.toolAffinity }
      : {}),
    ...(skill.manifest.triggers && skill.manifest.triggers.length > 0
      ? { triggers: skill.manifest.triggers }
      : {}),
    priority: skill.manifest.priority,
    loading: { mechanism },
  };
}

/** Scalar + tool-affinity filter for `skills__list`: true when `s` passes every provided filter. */
function matchesListFilters(s: ListedSkill, filter: SkillsListInput): boolean {
  if (filter.scope && s.scope !== filter.scope) return false;
  if (filter.loading_strategy && s.loadingStrategy !== filter.loading_strategy) return false;
  if (filter.status && s.status !== filter.status) return false;
  if (filter.modified_since && s.modifiedAt && s.modifiedAt < filter.modified_since) return false;
  if (filter.tool_affinity !== undefined && !matchesToolAffinityFilter(s, filter.tool_affinity)) {
    return false;
  }
  return true;
}

/**
 * Tool-affinity filter: an empty/whitespace target matches nothing; otherwise
 * the skill must carry a `tool-affinity` pattern that matches the target.
 */
function matchesToolAffinityFilter(s: ListedSkill, toolAffinity: string): boolean {
  // Short-circuit empty/whitespace-only target: an empty string would
  // match `*`-pattern skills via `toolMatches`, but the operator's
  // intent is clearly "no tool", which should match nothing rather
  // than every wildcard skill.
  const target = toolAffinity.trim();
  if (target.length === 0) return false;
  const patterns = s.toolAffinity ?? [];
  if (patterns.length === 0) return false;
  return patterns.some((p) => toolMatches(target, p));
}

/**
 * The tier of the skills directory `path` sits in, given `workDir`, or `null`
 * when it is in none. A Layer 3 skill id names a file in a directory the loader
 * scans, and only those: `{workDir}/skills/`, `{workDir}/workspaces/<wsId>/skills/`
 * and `{workDir}/users/<userId>/skills/`. The rest of a workspace or user tree
 * (its files, conversations, tasks) is not a skill, whatever its contents parse
 * as, so no skill tool reads or writes there.
 */
function skillTierOfPath(workDir: string, path: string): WritableScope | null {
  const work = resolve(workDir);
  const target = resolve(path);
  if (target.startsWith(`${join(work, "skills")}/`)) return "org";
  for (const [dir, scope] of [
    ["workspaces", "workspace"],
    ["users", "user"],
  ] as const) {
    const root = `${join(work, dir)}/`;
    if (!target.startsWith(root)) continue;
    // `<owner>/skills/<entry>…`: an owner, the skills dir, and something in it.
    const [owner, skillsDir, entry] = target.slice(root.length).split("/");
    return owner && skillsDir === "skills" && entry ? scope : null;
  }
  return null;
}

/**
 * Defend against symlink escape from inside a skills directory. A writer with
 * access to `{workDir}/workspaces/{wsId}/skills/` could drop a symlink
 * (`evil.md` → `/etc/passwd`, or → a file elsewhere in the workspace tree);
 * `path.resolve()` normalizes `..` but doesn't resolve symlinks, so the lexical
 * check passes. `realpathSync` chases the link, and the real path must again
 * sit in a skills directory or a connector skill root.
 *
 * The work dir and the connector roots are real-pathed too, since they may pass
 * through a symlink (e.g. macOS tmpdirs live under `/var/folders/...` which is a
 * symlink into `/private/var/...`).
 *
 * Throws if the realpath escapes; returns the real path on success.
 * Caller has already verified existence (this is the second gate).
 */
function realPathInSkillDirOrThrow(
  runtime: Runtime,
  target: string,
  authoringGuidePath: string,
): string {
  const real = realpathSync(target);
  const realOrSelf = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const inConnectorRoot = connectorSkillRoots(authoringGuidePath)
    .map(realOrSelf)
    .some((root) => real === root || real.startsWith(`${root}/`));
  const realWorkDir = realOrSelf(runtime.getWorkDir());
  if (
    !inConnectorRoot &&
    !skillTierOfPath(realWorkDir, real) &&
    !isManagedSkillPath(realWorkDir, real)
  ) {
    throw new Error(`Skill path "${target}" resolves through a symlink outside allowed roots`);
  }
  return real;
}

/**
 * Boundary check that catches symlink-based tenant escape.
 *
 * `realPathUnderAnyRootOrThrow` only verifies the realpath sits under
 * SOME allowed root. That's insufficient when the link target is itself
 * inside the platform's roots — e.g. a symlink at
 * `{workDir}/workspaces/wsA/skills/evil.md` pointing to
 * `{workDir}/workspaces/wsB/skills/secret.md` passes the under-root
 * check, but `snapshotSkillVersion`'s copy (and `readSkillById`'s
 * `parseSkillFile`) then follow the link and read wsB's content from a
 * caller authorised only for wsA.
 *
 * This helper additionally requires the realpath's scope and tenant
 * identifier to match the lexical declaration:
 *
 *   1. realScope === expectedScope — catches tier-jumping (workspace
 *      symlink → user file, etc.) AND outside-workdir paths (the local
 *      fallback below classifies those as `"provided"`, which never
 *      matches an `expectedScope` of `workspace` / `user` / `org`).
 *   2. realWsId === lexicalWsId for workspace scope — catches
 *      cross-workspace symlinks within `{workDir}/workspaces/`.
 *   3. realUserId === lexicalUserId for user scope — same for
 *      `{workDir}/users/`.
 *
 * Called from update / delete (after existsSync, before
 * any FS read or write that follows symlinks) and from skills__read.
 */
function assertSymlinkBoundaryOrThrow(
  runtime: Runtime,
  target: string,
  expectedScope: WritableScope | "provided",
): void {
  const real = realpathSync(target);
  const workDir = runtime.getWorkDir();
  // realpath the workDir too so macOS tmpdir paths
  // (`/var/folders/...` → `/private/var/folders/...`) don't make every
  // legit comparison fail. Both sides need the same "real" base.
  let realWorkDir = workDir;
  try {
    realWorkDir = realpathSync(workDir);
  } catch {
    /* fall back to lexical workDir */
  }

  // Compute realScope from the realpath against the realpath'd workDir, with
  // the same skills-directory rule as `scopeOfPath`: a link out of `skills/`
  // into the rest of the workspace or user tree is not in any tier.
  const realScope: WritableScope | "provided" = skillTierOfPath(realWorkDir, real) ?? "provided";

  // A managed skill links only within its own owner's managed stores.
  if (isManagedSkillPath(workDir, target)) {
    const owner = (p: string, base: string) =>
      relative(resolve(base), p).split(sep).slice(0, 2).join("/");
    if (
      !isManagedSkillPath(realWorkDir, real) ||
      owner(real, realWorkDir) !== owner(resolve(target), workDir)
    ) {
      throw new Error(
        `Skill path "${target}" resolves through a symlink outside its plugin's store`,
      );
    }
    return;
  }

  if (realScope !== expectedScope) {
    throw new Error(
      `Skill path "${target}" resolves through a symlink to a different scope ` +
        `(declared ${expectedScope}, real ${realScope})`,
    );
  }

  if (expectedScope === "workspace") {
    const lexWs = extractWsIdFromPath(target, workDir);
    const realWs = extractWsIdFromPath(real, realWorkDir);
    if (lexWs !== realWs) {
      throw new Error(
        `Skill path "${target}" resolves through a symlink to a different workspace ` +
          `(declared "${lexWs}", real "${realWs}")`,
      );
    }
  }
  if (expectedScope === "user") {
    const lexUser = extractUserIdFromPath(target, workDir);
    const realUser = extractUserIdFromPath(real, realWorkDir);
    if (lexUser !== realUser) {
      throw new Error(
        `Skill path "${target}" resolves through a symlink to a different user ` +
          `(declared "${lexUser}", real "${realUser}")`,
      );
    }
  }
}

async function readSkillById(
  runtime: Runtime,
  authoringGuidePath: string,
  id: string,
): Promise<ReadResult | null> {
  if (!id) return null;

  // Dispatch by id scheme.
  if (id === AUTHORING_GUIDE_URI || id.startsWith(SKILL_URI_PREFIX)) {
    if (id !== AUTHORING_GUIDE_URI) {
      // Only the one Layer 1 resource is exposed by URI.
      return null;
    }
    if (!existsSync(authoringGuidePath)) return null;
    const skill = parseSkillFile(authoringGuidePath);
    if (!skill) return null;
    return buildReadResult(skill, {
      id,
      layer: 1,
      scope: "provided",
      source: { uri: id, path: authoringGuidePath, connector: "nb__skills" },
      modifiedAt: readSkillMtime(authoringGuidePath),
    });
  }

  // Treat as filesystem path. Two security gates:
  //   1. Lexical: the resolved path (.. normalized) sits in a skills directory
  //      or a connector skill root. Cheap; rejects most attacks before any FS
  //      access.
  //   2. Real: realpath chases symlinks and re-checks. Defends against symlink
  //      escape from inside a skills directory.
  if (!scopeOfPath(runtime, id, authoringGuidePath)) {
    throw new Error(unrecognizedIdMessage(id));
  }

  if (!existsSync(id)) return null;
  realPathInSkillDirOrThrow(runtime, id, authoringGuidePath);
  const skill = parseSkillFile(id);
  if (!skill) return null;
  return buildReadResult(skill, {
    id,
    layer: 3,
    scope: skill.manifest.scope ?? inferScopeFromPath(id, runtime.getWorkDir()),
    source: { path: id },
    modifiedAt: readSkillMtime(id),
  });
}

/**
 * `skills__read` core: resolve one skill by id (a `skill://` URI or a
 * filesystem path), enforcing scope permission and the symlink boundary
 * before reading. Throws on unexpected errors; the tool wrapper turns those
 * into an `isError` result.
 */
/**
 * Render one `_versions/` snapshot as a read result. Split out of
 * `readSkillHandler` so the live-read path keeps its shape; the caller has
 * already run every scope/permission/symlink gate.
 */
function renderSkillVersion(
  id: string,
  version: string,
  isUri: boolean,
): TypedToolResult<typeof SkillsReadOutput> {
  if (isUri) {
    return errorResult(
      new Error(
        "`version` is not supported for `skill://` ids — connector skills have no history.",
      ),
    );
  }
  const raw = readSkillVersionRaw(id, version);
  if (raw === null) {
    return {
      content: textContent(
        `No version "${version}" for "${id}". Call skills__history to list available versions.`,
      ),
      isError: true,
    };
  }
  const parsed = parseSkillContent(raw, id, { cap: false });
  if (!parsed) {
    return errorResult(new Error(`Snapshot "${version}" of "${id}" could not be parsed.`));
  }
  return {
    content: textContent(`Version ${version} of ${id}\n\n${parsed.body}`),
    structuredContent: {
      id,
      version,
      body: parsed.body,
      manifest: parsed.manifest,
    },
    isError: false,
  };
}

async function readSkillHandler(
  runtime: Runtime,
  authoringGuidePath: string,
  input: SkillsReadInput,
): Promise<TypedToolResult<typeof SkillsReadOutput>> {
  const { id, version } = input;
  // Determine scope for the permission check before any FS work.
  // skill:// URIs always resolve to the Layer 1 connector resource;
  // anything else is path-derived.
  const isUri = id === AUTHORING_GUIDE_URI || id.startsWith(SKILL_URI_PREFIX);
  const scope = isUri ? "provided" : scopeOfPath(runtime, id, authoringGuidePath);
  if (!scope) {
    return {
      content: textContent(unrecognizedIdMessage(id)),
      isError: true,
    };
  }
  // Existence before permission. A stale `id` (e.g. a path the
  // agent cached before the skill was moved to a workspace dir)
  // should report "not found" — telling the caller their file
  // is gone. Reporting "permission denied" on a missing path
  // sends the agent down a hallucination loop trying to fix a
  // role instead of refreshing its path. (skill:// URIs skip
  // this — existence is checked inside readSkillById.)
  //
  // Trade-off: an authenticated tenant member can now distinguish
  // "file exists but I lack permission" from "file doesn't exist"
  // for paths in other workspaces — a thin filename-existence
  // oracle. Severity is low in our threat model: skill filenames
  // are not secrets, content is still gated by checkPathAccess,
  // and the caller is already inside the tenant. If a future
  // deployment needs to close this oracle, gate the existence
  // check behind the same scope-allowance that `checkPathAccess`
  // applies (e.g. only run existsSync for paths in the caller's
  // own workspace / user dir / org).
  if (!isUri && !existsSync(id)) {
    return {
      content: textContent(
        `Skill not found at "${id}". The file may have been moved or deleted — ` +
          `call skills__list to get current paths.`,
      ),
      isError: true,
    };
  }
  const permission = await checkPathAccess(runtime, id, scope, "read");
  if (!permission.allowed) {
    return permissionDenied(permission.reason ?? "Permission denied", {
      path: id,
      scope,
      role: currentRoleHint(runtime, scope),
    });
  }
  // Symlink-boundary check (skipped for skill:// URIs which
  // dispatch to the resource handler, not the filesystem path).
  // Without this, a tenant member could symlink another
  // workspace's skill into their own dir and read its
  // contents via parseSkillFile (which follows symlinks).
  if (!isUri) {
    try {
      assertSymlinkBoundaryOrThrow(runtime, id, scope);
    } catch (err) {
      return errorResult(err);
    }
  }
  // A snapshot read runs the SAME scope/permission/symlink gates above and
  // only then swaps which file is parsed — history must never be a side door
  // to content the live path would refuse.
  if (version) return renderSkillVersion(id, version, isUri);
  const result = await readSkillById(runtime, authoringGuidePath, id);
  if (!result) {
    return {
      content: textContent(`Skill not found: ${id}`),
      isError: true,
    };
  }
  return {
    // `content` carries the full body + manifest because the
    // engine never surfaces `structuredContent` to the model;
    // `structuredContent` keeps the typed copy for `/mcp` clients
    // and the UI. See `renderRead`.
    content: textContent(renderRead(result)),
    structuredContent: result,
    isError: false,
  };
}

/**
 * `nb__use_skill` tool definition, registered by the system-tools factory
 * rather than on this source.
 *
 * The catalog it reads from is rendered into the stable system prefix on
 * every turn, so the move to activate against it must be reachable on every
 * turn too. Kernel-direct tools are the only ones in every run's list; any
 * other is called through `nb__call_tool`, whose first call is held for the
 * tool's schema, a round trip paid in exactly the conversations where the
 * catalog is doing its job. It is in `DIRECT_KERNEL_TOOLS`
 * (`tools/surfacing.ts`).
 *
 * Its siblings stay on the `skills` source, and the split is the DRIVER axis
 * that file documents, not an exception to it: `skills__list`/`read`/`create`
 * are authoring tools the agent reaches for while *editing* skills, which is
 * occasional and worth the round trip. This one is how the agent *uses* a skill
 * mid-task. Different audience, different resting place.
 */
export function createUseSkillToolDef(runtime: Runtime): KernelTool {
  return typedTool({
    name: "use_skill",
    requires: "seat",
    description: USE_SKILL_DESCRIPTION,
    inputSchema: UseSkillInput,
    outputSchema: SkillsUseOutput,
    handler: async (input) => {
      try {
        return await handleUseSkill(runtime, input);
      } catch (err) {
        return errorResult(err);
      }
    },
  });
}

/**
 * What `nb__use_skill` tells the model when a server-published skill's body
 * could not be fetched. The two causes call for different next steps: an
 * unreachable server may answer a retry; content that fails verification will
 * not load until the server's listing and files agree again.
 */
function skillLoadFailureMessage(name: string, reason: "unreachable" | "unverified"): string {
  return reason === "unreachable"
    ? `Skill "${name}" could not be loaded: its server did not answer. Try again shortly.`
    : `Skill "${name}" could not be loaded: its server returned content that does not match the skill it listed (digest, size, or frontmatter), so it was not used. Retrying will not help until the server is fixed; continue without this skill.`;
}

/**
 * Whether a skill is already in this conversation's context: delivered by an
 * earlier activation or surface-once injection, or composed into this turn's
 * prompt (declared, or matched by a trigger), which no event records. A task
 * run has no conversation, so only the composed check applies there.
 */
async function alreadyLoaded(runtime: Runtime, name: string): Promise<boolean> {
  const ctx = getRequestContext();
  if (ctx?.composedSkills?.includes(name)) return true;
  if (!ctx?.conversationId) return false;
  // The conversation is read in the request's workspace only; both lookups
  // throw when the request carries no workspace or no identity.
  const events = await readConvEvents(
    runtime,
    runtime.requireWorkspaceId(),
    ctx.conversationId,
    runtime.resolveRequestUserId(runtime.getCurrentIdentity() ?? undefined),
  );
  return !!events && collectDeliveredSkillNames(events).has(name);
}

/**
 * `nb__use_skill` core: deliver a catalog skill's full body into the
 * conversation, exactly once.
 *
 * Resolution goes through {@link Runtime.listActivatableSkills} — the same
 * workspace-walled union the catalog is projected from — so a skill in
 * another workspace can neither be named nor delivered here. The
 * already-delivered check reads the conversation's own event log (the
 * request-context conversation, not a caller-supplied id): a prior
 * `skill.activated` OR surface-once `connector.skill.injected` for the same
 * name answers "already loaded" instead of a second copy, with the same
 * compaction-resurface allowance the overlay path has.
 *
 * On delivery, the result carries the `SKILL_ACTIVATED_META_KEY` marker; the
 * ENGINE (not this handler) emits the persisted `skill.activated` event from
 * it, because only the engine knows the runId/toolCallId and holds the run's
 * surface-once dedup set. The body itself persists via the normal `tool.done`
 * event — no synthetic history message, no `connector.skill.injected`.
 */

async function handleUseSkill(
  runtime: Runtime,
  input: UseSkillInput,
): Promise<TypedToolResult<typeof SkillsUseOutput>> {
  const { name } = input;
  const { wsId, userId } = resolveCallContext(runtime);
  if (!wsId) {
    return {
      content: textContent(
        "nb__use_skill requires a workspace in scope — call it from a chat or task session.",
      ),
      isError: true,
    };
  }

  const activatable = await runtime.listActivatableSkills(wsId, userId);
  const skill = activatable.find((s) => s.name === name);
  if (!skill) {
    // Names, not bodies: the miss message must stay small however large the
    // catalog is. `activatable` is already sorted.
    const hint =
      activatable.length > 0
        ? ` Available skills: ${activatable.map((s) => s.name).join(", ")}.`
        : " No skills are available to load in this workspace.";
    return {
      content: textContent(`Unknown skill "${name}".${hint}`),
      isError: true,
    };
  }

  // Already in context: delivered earlier in this conversation, or composed
  // into this turn (`alreadyLoaded`). Read from request context, never a
  // caller-named id, so no ownership gate is needed.
  if (await alreadyLoaded(runtime, name)) {
    const out: SkillsUseOutput = { status: "already_loaded", name };
    return {
      content: textContent(
        `Skill "${name}" is already loaded in this conversation — its guidance is in context above; no need to load it again.`,
      ),
      structuredContent: out,
      isError: false,
    };
  }

  // A server-published skill's body is fetched here, on activation — the
  // MCP Skills Extension forbids fetching it ahead of need.
  const loaded = skill.loadBody ? await skill.loadBody() : { ok: true as const, body: skill.body };
  if (!loaded.ok) {
    return { content: textContent(skillLoadFailureMessage(name, loaded.reason)), isError: true };
  }
  const body = loaded.body;

  // Cap the delivered body with the same budget every other prompt-bound
  // skill body gets (a server-published body is capped when fetched;
  // filesystem bodies are capped here).
  const capped = truncateMarkdownToBudget(body, MAX_SKILL_BODY_CHARS);
  const tokens = approxTokens(capped.body);
  const out: SkillsUseOutput = { status: "loaded", name: skill.name, scope: skill.scope, tokens };
  return {
    content: textContent(formatActivatedSkillBlock(skill.name, skill.scope, capped.body)),
    structuredContent: out,
    isError: false,
    _meta: {
      [SKILL_ACTIVATED_META_KEY]: { skillName: skill.name, scope: skill.scope, tokens },
    },
  };
}

function buildReadResult(
  skill: Skill,
  base: {
    id: string;
    layer: 1 | 3;
    scope: "org" | "workspace" | "user" | "provided";
    source: ReadResult["source"];
    modifiedAt?: string;
  },
): ReadResult {
  const m = skill.manifest;
  return {
    id: base.id,
    content: skill.body,
    layer: base.layer,
    scope: base.scope,
    source: base.source,
    metadata: {
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      priority: m.priority,
      loadingStrategy: m.loadingStrategy,
      ...(m.toolAffinity && m.toolAffinity.length > 0 ? { toolAffinity: m.toolAffinity } : {}),
      ...(m.triggers && m.triggers.length > 0 ? { triggers: m.triggers } : {}),
      status: m.status,
    },
    ...(base.modifiedAt ? { modifiedAt: base.modifiedAt } : {}),
    ...(skillBodyChars(skill.body) > MAX_SKILL_BODY_CHARS
      ? { overLimitBy: skillBodyChars(skill.body) - MAX_SKILL_BODY_CHARS }
      : {}),
  };
}

/**
 * Derive a scope label from a filesystem path. Used by `skills__read`
 * when the manifest doesn't carry an explicit scope.
 *
 * Decision matrix mirrors `stampDerivedScope` in runtime.ts so the LIST
 * tool and the READ tool agree on what's mutable. A skill under
 * `{workDir}/skills/` is real platform-tier (writable by org admins);
 * anything outside the three workDir roots is connector-tier (vendored
 * with the platform binary or an MCP connector, and read-only).
 */
function inferScopeFromPath(
  path: string,
  workDir: string,
): "org" | "workspace" | "user" | "provided" {
  const resolved = resolve(path);
  if (resolved.startsWith(`${resolve(workDir, "workspaces")}/`)) return "workspace";
  if (resolved.startsWith(`${resolve(workDir, "users")}/`)) return "user";
  if (resolved.startsWith(`${resolve(workDir, "skills")}/`)) return "org";
  return "provided";
}

/**
 * Replay the skill-load ledger — every channel, not just `skills.loaded`.
 *
 * The projection lives in `skills/load-ledger.ts`; this function owns the
 * access gate, the conversation set, and the filters. Every read is in the
 * active workspace: when `conversation_id` is provided, scan just that
 * conversation if the caller owns it there; otherwise scan every conversation
 * the caller owns there. A conversation in another workspace yields no rows. The cross-conv scan
 * reads each jsonl in turn — intentionally simple; there is no derived index.
 */
async function loadingLog(
  runtime: Runtime,
  filter: SkillsLoadingLogInput,
): Promise<SkillLoadRow[]> {
  // Conversations are single-owner: every conversation read here must belong to
  // the caller. Without an identity we refuse rather than scan — the
  // top-level store holds every user's conversations and an
  // unauthenticated scan would leak peer skills.loaded events.
  const identity = runtime.getCurrentIdentity();
  if (!identity) {
    throw new Error("skills__loading_log requires an authenticated identity");
  }
  const access = { userId: identity.id };
  // Throws when no workspace is in scope: never a read across workspaces.
  const wsId = runtime.requireWorkspaceId();

  const convIds = await resolveLoadingLogConvIds(runtime, wsId, filter, access);

  const out: SkillLoadRow[] = [];
  for (const convId of convIds) {
    const events = await readConvEvents(runtime, wsId, convId, access.userId);
    if (!events) continue;
    for (const row of projectSkillLoads(convId, events)) {
      if (matchesLoadingLogFilter(row, filter)) out.push(row);
    }
  }
  // Sort by timestamp for stable ordering across conversations.
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  return out;
}

/** Resolve the conversation ids to scan for `skills__loading_log`, scoped to the caller. */
async function resolveLoadingLogConvIds(
  runtime: Runtime,
  wsId: string,
  filter: SkillsLoadingLogInput,
  access: { userId: string },
): Promise<string[]> {
  if (filter.conversation_id) {
    // Explicit-id branch: verify ownership in this workspace before reading
    // events. `findConversation` returns null for not-found, foreign-owner,
    // and another workspace alike, so all three yield no entries.
    const owned = await runtime.findConversation(wsId, filter.conversation_id, access);
    if (!owned) return [];
    return [filter.conversation_id];
  }
  return listOwnedConversationIds(runtime, wsId, access);
}

/**
 * True when a ledger row passes the loading-log filters.
 *
 * `skill` matches either the stable id or the name: only `skills.loaded`
 * records an id, so an id-only match would silently drop every `tool_use` and
 * `activation` row — the two channels this tool exists to surface — and make a
 * per-skill query look like the skill never loaded.
 */
function matchesLoadingLogFilter(row: SkillLoadRow, filter: SkillsLoadingLogInput): boolean {
  if (filter.since && row.ts < filter.since) return false;
  if (filter.until && row.ts > filter.until) return false;
  if (filter.loaded_by && row.loaded_by !== filter.loaded_by) return false;
  if (filter.skill && row.skill !== filter.skill && row.skill_id !== filter.skill) return false;
  return true;
}

/**
 * Read raw conversation events for the given id from the caller's partition
 * of `wsId`. Returns `null` for not-found, `[]` for a conversation that holds
 * no events.
 */
async function readConvEvents(
  runtime: Runtime,
  wsId: string,
  convId: string,
  ownerId: string,
): Promise<ConversationEvent[] | null> {
  const store = await runtime.resolveConversationStore(wsId, convId, ownerId);
  if (!store) return null;
  return store.readEvents(convId);
}

/**
 * Conversation ids owned by the caller IN THE ACTIVE WORKSPACE, through
 * `runtime.listConversations`, which reads only the caller's partition of
 * that workspace. Walks paginated results so a workspace with many owned
 * conversations is covered.
 *
 * Workspace-scoped because `skills` is a workspace source and skills are
 * workspace-tiered: "which skills loaded" is a question about THIS workspace.
 */
async function listOwnedConversationIds(
  runtime: Runtime,
  wsId: string,
  access: { userId: string },
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  // Fixed page size; enough that a normal workspace gets one page. Loop until done.
  while (true) {
    const page = await runtime.listConversations(
      wsId,
      { limit: 200, ...(cursor ? { cursor } : {}) },
      access,
    );
    for (const c of page.conversations) ids.push(c.id);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return ids;
}

function errorResult(err: unknown): ToolErrorResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: textContent(message),
    isError: true,
  };
}

// ── Human-readable renderings for tool `content` field ─────────────────
//
// The engine surfaces only `content` to the model — `structuredContent`
// reaches `/mcp` clients and the UI but never the in-process agent loop.
// So `content` must carry everything the model needs to act:
//
//   - For *status/enumeration* tools (`loading_log`) a short summary line
//     is sufficient; the model only needs the gist.
//   - For *enumeration the model must read* (`list`) and *document fetch*
//     (`read`) the payload itself goes in `content` — IDs for `list`, the
//     full body + manifest for `read` — because the structured copy is
//     invisible to the model. `files__read` and `conversations__get` embed
//     their bodies the same way.

function summarizeList(skills: ListedSkill[]): string {
  if (skills.length === 0) return "0 skills";
  const byScope = new Map<string, number>();
  for (const s of skills) byScope.set(s.scope, (byScope.get(s.scope) ?? 0) + 1);
  const breakdown = Array.from(byScope.entries())
    .sort()
    .map(([scope, count]) => `${count} ${scope}`)
    .join(", ");
  const header = `${skills.length} skill${skills.length === 1 ? "" : "s"} (${breakdown})`;
  // Emit one row per skill so an LLM consumer can read IDs without
  // depending on structuredContent (which the engine doesn't surface to
  // the model). Rows are stable & terse: id, scope/layer/type/priority
  // tags, status if not active, and a truncated description.
  const lines = skills.map((s) => {
    const tags: string[] = [`L${s.layer}`, s.scope];
    if (s.loadingStrategy) tags.push(s.loadingStrategy);
    if (s.priority != null) tags.push(`p${s.priority}`);
    if (s.status && s.status !== "active") tags.push(s.status);
    const meta = `(${tags.join(" ")})`;
    const desc = s.description ? ` — ${s.description.slice(0, 100)}` : "";
    return `- ${s.id} ${meta}${desc}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

function summarizeRead(skill: ReadResult): string {
  const m = skill.metadata;
  const parts = [`${m.name} (L${skill.layer} ${skill.scope})`];
  // `loads:` reports the resolved MECHANISM (always / tool_affinity / trigger /
  // none) — how the skill actually reaches the prompt — not the raw
  // `loadingStrategy` field (which renderRead prints separately below). A
  // `dynamic` skill with tool-affinity loads via `tool_affinity`; one with
  // neither signal is `none` (catalog-only, inert until the catalog ships).
  if (m.loadingStrategy) parts.push(`loads: ${resolveLoadingMechanism(m)}`);
  return parts.join(" · ");
}

// Render the full skill for the model-visible `content` field: header,
// then the parsed manifest fields the description promises, then the
// markdown body. `read`'s entire purpose is to deliver the skill to the
// caller, and the body lives only here for the in-process agent (the
// structured copy never reaches the model). Manifest leads and the body
// trails so that if `boundToolResultForModel` trims at
// MAX_TOOL_RESULT_CHARS the metadata survives and only the body tail is
// cut — the same small-first ordering `conversations__get` uses.
//
// The field list is explicit (not a spread of `metadata`) so it stays a
// deliberate subset — the same minimum-sufficient-surface contract the
// schema uses. Keep it in sync with `SKILLS_READ_DESCRIPTION` and
// `SkillDetail.metadata` when adding a field: type, description, renderer,
// and tests move together.
function renderRead(skill: ReadResult): string {
  const m = skill.metadata;
  const fields = [summarizeRead(skill), `id: ${skill.id}`, `source: ${skill.source}`];
  if (m.description) fields.push(`description: ${m.description}`);
  if (m.loadingStrategy) fields.push(`loading-strategy: ${m.loadingStrategy}`);
  if (m.priority != null) fields.push(`priority: ${m.priority}`);
  // `status` always renders — `buildReadResult` defaults it to "active", so
  // the description's promise of a `status` field holds for every skill
  // (an audit's first question is "active or disabled?").
  if (m.status) fields.push(`status: ${m.status}`);
  if (m.toolAffinity?.length) fields.push(`tool-affinity: ${m.toolAffinity.join(", ")}`);
  if (m.triggers?.length) fields.push(`triggers: ${m.triggers.join(", ")}`);
  if (skill.modifiedAt) fields.push(`modified: ${skill.modifiedAt}`);
  if (skill.overLimitBy) {
    fields.push(
      `over-limit-by: ${skill.overLimitBy} characters past the ${MAX_SKILL_BODY_CHARS}-character limit; its last sections are cut when it loads`,
    );
  }
  return `${fields.join("\n")}\n\n---\n\n${skill.content}`;
}

function summarizeLog(rows: SkillLoadRow[]): string {
  if (rows.length === 0) return "No skill loads match the filters.";
  const missed = rows.filter((r) => r.status !== undefined).length;
  const missedNote = missed > 0 ? `; ${missed} bound skill(s) did not arrive (see status)` : "";
  const conversations = new Set(rows.map((r) => r.conv_id)).size;
  // Channel breakdown is the point of the ledger — a channel that never fires
  // should be legible as a missing key, not inferred from a total.
  const byChannel = new Map<SkillLoadedBy, number>();
  for (const r of rows) byChannel.set(r.loaded_by, (byChannel.get(r.loaded_by) ?? 0) + 1);
  const breakdown = [...byChannel.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([channel, n]) => `${channel} ${n}`)
    .join(", ");
  const plural = rows.length === 1 ? "" : "s";
  const convPlural = conversations === 1 ? "" : "s";
  return `${rows.length} skill load${plural} across ${conversations} conversation${convPlural} (${breakdown})${missedNote}`;
}

// ── Mutation handlers ────────────────────────────────────────────────────

type WritableScope = "org" | "workspace" | "user";

interface PermissionDecision {
  allowed: boolean;
  reason?: string;
}

type AccessMode = "read" | "write";

/**
 * Path-derived permission gate. The workspace and user identifiers come
 * from the on-disk path being mutated (or read), NOT from the request
 * context, so a workspace admin in `wsA` can't mutate / read a skill at
 * `{workDir}/workspaces/wsB/skills/...` by naming the path directly.
 *
 * Strict cross-tenant policy: workspace skills require explicit
 * membership in the workspace named by the path (no silent org-admin
 * override into untouched workspaces — operators must switch to the
 * workspace explicitly). User skills require the caller's identity id
 * to match the user-segment in the path.
 *
 * Tier rules (read | write):
 *   - connector      — read: anyone (Layer 1 vendored). write: refused (caller side).
 *   - org         — read: any tenant member.            write: org admin.
 *   - workspace   — read+write: must be a member of the path's workspace.
 *                   write also requires `admin` role in that workspace.
 *   - user        — read+write: only the owning user.
 *
 * For "create" operations the path doesn't exist yet — pass the
 * destination directory as `path` (e.g. `{workDir}/workspaces/{wsId}/skills`).
 * The wsId/userId derivation works on directory paths the same way.
 */
async function checkPathAccess(
  runtime: Runtime,
  path: string,
  scope: WritableScope | "provided",
  mode: AccessMode,
): Promise<PermissionDecision> {
  const identity = runtime.getCurrentIdentity();
  if (!identity) return { allowed: false, reason: "No authenticated identity" };

  const workDir = runtime.getWorkDir();

  if (isManagedSkillPath(workDir, path)) {
    return managedSkillAccess(runtime, path, workDir, identity, mode);
  }
  if (scope === "provided") return connectorAccess(mode);
  if (scope === "org") return orgAccess(mode, ORG_ADMIN_ROLES.has(identity.orgRole));
  if (scope === "user") return userScopeAccess(path, workDir, identity);
  return workspaceScopeAccess(runtime, path, workDir, identity, mode);
}

/** Authenticated caller identity — the non-null shape `checkPathAccess` has already gated on. */
type SkillIdentity = NonNullable<ReturnType<Runtime["getCurrentIdentity"]>>;

/**
 * A plugin's managed skill: read under its owner's wall (a member of the
 * workspace whose store holds it, or the person whose store does), never
 * written. A person's unbound one reaches an agent only where its plugin is on
 * ({@link offHereForAgent}).
 */
async function managedSkillAccess(
  runtime: Runtime,
  path: string,
  workDir: string,
  identity: SkillIdentity,
  mode: AccessMode,
): Promise<PermissionDecision> {
  if (mode === "write") {
    return { allowed: false, reason: managedSkillMessage(path) };
  }
  if (extractUserIdFromPath(path, workDir)) {
    const access = userScopeAccess(path, workDir, identity);
    if (!access.allowed || !offHereForAgent(runtime, path, workDir, identity)) return access;
    return {
      allowed: false,
      reason:
        "This skill came with a plugin of the user's own that is off in this workspace. " +
        "Only the user turns it on, from the plugin's page",
    };
  }
  return workspaceScopeAccess(runtime, path, workDir, identity, "read");
}

/**
 * Whether `path` is an unbound skill of a person's plugin that is off in the
 * call's workspace (ADR-0069), asked for by anyone but the shell (`shellCall`,
 * as {@link autoLoadWriteRefusal} reads it): its owner reads it on its page
 * wherever they are, and an agent that kept its id does not. The pool a run
 * loads says what is on; `keepOffHere` leaves in a skill turned off on its own,
 * which stays readable.
 */
function offHereForAgent(
  runtime: Runtime,
  path: string,
  workDir: string,
  identity: SkillIdentity,
): boolean {
  if (getRequestContext()?.shellCall) return false;
  const target = resolve(path);
  const { pluginSkills } = managedSkillRoots(workDir, { kind: "person", userId: identity.id });
  if (!target.startsWith(`${resolve(pluginSkills)}${sep}`)) return false;
  const { wsId } = resolveCallContext(runtime);
  return !runtime
    .loadConversationSkills(wsId, identity.id, { keepOffHere: true })
    .some((s) => s.sourcePath !== undefined && resolve(s.sourcePath) === target);
}

/** Connector-tier access: Layer 1 vendored skills are world-readable, never mutable. */
function connectorAccess(mode: AccessMode): PermissionDecision {
  if (mode === "read") return { allowed: true };
  return { allowed: false, reason: "Connector (Layer 1) skills are vendored and not mutable" };
}

/** Org-tier access: any tenant member reads; only org admins write. */
function orgAccess(mode: AccessMode, isOrgAdmin: boolean): PermissionDecision {
  if (mode === "read") return { allowed: true };
  return isOrgAdmin
    ? { allowed: true }
    : { allowed: false, reason: "Org-scope writes require org admin" };
}

/** User-tier access: read+write only for the owning user named by the path (no org-admin override). */
function userScopeAccess(
  path: string,
  workDir: string,
  identity: SkillIdentity,
): PermissionDecision {
  const pathUserId = extractUserIdFromPath(path, workDir);
  if (!pathUserId) {
    return { allowed: false, reason: "Could not derive user id from path" };
  }
  if (pathUserId === identity.id) return { allowed: true };
  // Strict — no org-admin override across users. Operators access
  // their own user-tier skills only.
  return {
    allowed: false,
    reason: `User-scope skills are scoped to their owning user (${pathUserId})`,
  };
}

/**
 * Workspace-tier access: read+write require membership in the workspace named
 * by the path; write additionally requires the shared admin-role gate.
 */
async function workspaceScopeAccess(
  runtime: Runtime,
  path: string,
  workDir: string,
  identity: SkillIdentity,
  mode: AccessMode,
): Promise<PermissionDecision> {
  const pathWsId = extractWsIdFromPath(path, workDir);
  if (!pathWsId) {
    return { allowed: false, reason: "Could not derive workspace id from path" };
  }
  const ws = await runtime.getWorkspaceStore().get(pathWsId);
  if (!ws) return { allowed: false, reason: `Workspace "${pathWsId}" not found` };

  if (mode === "write") {
    // Workspace-scope write policy lives in the shared helper
    // (`canWriteWorkspaceScoped`): strict membership + admin role, no
    // org-admin override. All four workspace-write gates share it.
    const decision = canWriteWorkspaceScoped(identity, ws);
    return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason };
  }

  // Read: membership only (any role). Reads are deliberately NOT routed
  // through the write helper — a non-admin member may still read.
  const member = ws.members.find((m) => m.userId === identity.id);
  if (!member) {
    return {
      allowed: false,
      reason: `Not a member of workspace "${pathWsId}"`,
    };
  }
  return { allowed: true };
}

/**
 * Resolve the on-disk directory for a writable scope. Mirrors the layout
 * the loader scans (`{workDir}/skills`, `{workDir}/workspaces/{wsId}/skills`,
 * `{workDir}/users/{userId}/skills`). Throws when context is missing for
 * the requested scope so the caller can surface a clear error.
 */
function scopeDir(runtime: Runtime, scope: WritableScope): string {
  const workDir = runtime.getWorkDir();
  if (scope === "org") return join(workDir, "skills");
  if (scope === "workspace") {
    const wsId = runtime.requireWorkspaceId();
    return runtime.getWorkspaceContext(wsId).getDataPath("skills");
  }
  // user
  const identity = runtime.getCurrentIdentity();
  const userId = identity?.id;
  if (!userId) throw new Error("User-scope writes require an authenticated identity");
  return join(workDir, "users", userId, "skills");
}

/**
 * Reject identifiers that don't fit the loader's filename rules. Belt-
 * and-braces against tools whose JSON-schema gate is bypassed (e.g.
 * external MCP clients that don't validate enums).
 */
// Early path-traversal guard (runs before the target path is built + the
// permission check). Uses the canonical pattern so it's consistent with the
// schema's `validateSkill` — one source of truth, not a looser superset.
const VALID_NAME_RE = new RegExp(SKILL_NAME_PATTERN);
function assertValidName(name: string): void {
  if (!VALID_NAME_RE.test(name)) {
    throw new Error(
      `Invalid skill name "${name}" — lowercase letters, digits, and single hyphens only (no leading/trailing/consecutive hyphen)`,
    );
  }
}

/**
 * The two filesystem roots that hold connector-vendored skills (Layer 1):
 * the authoring guide's own directory (`src/skills/builtin`) and the
 * sibling core dir (`src/skills/core`). Computed from `authoringGuidePath`
 * so adding/moving connector skill roots happens in one place.
 */
function connectorSkillRoots(authoringGuidePath: string): string[] {
  return [resolve(authoringGuidePath, ".."), resolve(authoringGuidePath, "../../core")];
}

/**
 * Classify a filesystem path into a writable scope (`workspace` / `user` /
 * `org`), the read-only `connector` tier, or `null` if the path doesn't sit
 * in any skill directory ({@link skillTierOfPath}). Every skill tool that
 * takes a path id classifies it here first, so a path outside the skills
 * directories is an unrecognized id for all of them.
 *
 * Returning `null` for unclassified paths (rather than the previous "treat
 * as connector" fallback) is load-bearing: callers — especially mutation
 * handlers — distinguish "this is a real connector skill" from "this id is
 * garbage / bare name / wrong shape." The previous behavior turned every
 * mistyped path into a misleading "Connector (Layer 1) skills are vendored"
 * error.
 */
function scopeOfPath(
  runtime: Runtime,
  path: string,
  authoringGuidePath: string,
): WritableScope | "provided" | null {
  const tier = skillTierOfPath(runtime.getWorkDir(), path);
  if (tier) return tier;
  // A plugin's managed skill: read-only, read under its owner's wall.
  if (isManagedSkillPath(runtime.getWorkDir(), path)) return "provided";
  const real = resolve(path);
  for (const root of connectorSkillRoots(authoringGuidePath)) {
    if (real === root || real.startsWith(`${root}/`)) return "provided";
  }
  return null;
}

/**
 * Trigger a runtime reload of the boot-time skill pool after a mutation.
 *
 * `loadConversationSkills` reads workspace + user + org dirs fresh per
 * call, but the `SkillMatcher` (which scans triggers/keywords on
 * `runtime.chat()` to set `skillName`) is built only at boot and on
 * explicit `reloadSkills()`. Without this call, a freshly-created
 * org-tier skill won't match its triggers until the process restarts.
 *
 * Errors are swallowed: the on-disk write already succeeded, the file
 * will load on next boot, and the operator already has a successful
 * mutation result. Logging the failure beats failing the whole call.
 */
async function reloadBootSkills(runtime: Runtime): Promise<void> {
  try {
    await runtime.reloadSkills();
  } catch (err) {
    log.error("[skills] reloadSkills failed after mutation", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Render a permission-denied error with causation. The bare reason from
 * `checkPathAccess` ("Org-scope writes require org admin") leaves
 * the caller hypothesizing about why their path landed in that scope and
 * what role they actually have — surfaced as a real problem in production
 * when an agent looped trying to fix its role instead of fixing its `id`.
 *
 * Now appends:
 *   - which scope was inferred and that it came from the path prefix
 *   - the caller's current role (when known)
 *   - what an alternate-scope path would look like
 *
 * Self-correctable signal for both LLM agents and human operators.
 */
function permissionDenied(
  reason: string,
  context?: {
    path?: string;
    scope?: WritableScope | "provided";
    role?: string;
  },
): ToolErrorResult {
  const lines: string[] = [reason];
  if (context?.path && context.scope) {
    lines.push(
      `Path "${context.path}" classified as ${context.scope}-scope (derived from path prefix).`,
    );
    if (context.scope === "org") {
      lines.push(
        "If this skill should be workspace-scoped, the path would be " +
          "/data/workspaces/<wsId>/skills/<file>. Run skills__list to refresh paths.",
      );
    } else if (context.scope === "workspace") {
      lines.push(
        "If this skill should be user-scoped, the path would be " +
          "/data/users/<userId>/skills/<file>. Run skills__list to refresh paths.",
      );
    }
  }
  if (context?.role) {
    lines.push(`Your current role: ${context.role}.`);
  }
  return {
    content: textContent(lines.join("\n")),
    structuredContent: {
      error: reason,
      code: "permission_denied",
      ...(context?.path ? { path: context.path } : {}),
      ...(context?.scope ? { scope: context.scope } : {}),
      ...(context?.role ? { role: context.role } : {}),
    },
    isError: true,
  };
}

/** Best-effort role lookup for permission-denied causation messages. */
function currentRoleHint(runtime: Runtime, scope: WritableScope | "provided"): string | undefined {
  const identity = runtime.getCurrentIdentity();
  if (!identity) return undefined;
  if (scope === "workspace") {
    // Workspace role lives on the membership record, not the identity —
    // resolving it here would require the path's wsId and an async store
    // read. The org role is informative enough for the message.
    return `org=${identity.orgRole}`;
  }
  return identity.orgRole;
}

/**
 * Why a plugin's managed skill is not edited in place, and what to do instead.
 * Names the skill and its plugin when the file says them.
 */
function managedSkillMessage(path: string): string {
  let name = (path.split("/").pop() ?? "").replace(/\.md$/, "");
  let address: string | null = null;
  try {
    const skill = existsSync(path) ? parseSkillFile(path) : null;
    if (skill) {
      name = skill.manifest.name;
      address = managedSkillPlugin(skill.manifest.provenance?.source);
    }
  } catch {
    // An unreadable file is still in a plugin's store, and still not edited here.
  }
  return (
    `"${name}" is managed by ${address ? `the plugin ${address}` : "a plugin"}: it is replaced ` +
    "when the plugin updates and removed when it is uninstalled. Make your own copy with " +
    "skills__copy, then edit the copy."
  );
}

/** The error a write to a managed skill returns. */
function managedNotMutable(path: string): ToolErrorResult {
  const message = managedSkillMessage(path);
  return {
    content: textContent(message),
    structuredContent: {
      error: "skill_managed_by_plugin",
      suggested_action: "copy_with_skills__copy",
      message,
    },
    isError: true,
  };
}

function connectorNotMutable(): ToolErrorResult {
  // Structured error shape per the skill management design doc — the
  // `suggested_action` discriminator lets calling agents present the
  // right next step without parsing prose.
  //
  // TODO: the design doc shape also includes `connector` and `connectorVersion`
  // (e.g. `{connector: "synapse-collateral", connectorVersion: "0.5.2"}`). Those
  // aren't reachable here without threading connector context through every
  // mutation handler — for `skill://<connector>/<name>` we'd parse the URI
  // authority; for filesystem paths under the connector skill roots we'd
  // derive the connector from the path. Both also need the runtime's connector
  // registry for the version lookup. Filed as a follow-up.
  return {
    content: textContent(
      "Connector (Layer 1) skills ship with the connector and are versioned with it. " +
        "To change one, publish a new connector version — the platform cannot edit it in place.",
    ),
    structuredContent: {
      error: "skill_not_mutable_via_platform",
      layer: 1,
      suggested_action: "publish_new_connector_version",
      message:
        "This skill ships with the connector and is versioned with it. To change it, publish a new connector version.",
    },
    isError: true,
  };
}

/**
 * Honest error message for a skill `id` that doesn't fit any known form.
 * Replaces the previous `(platform/workspace/user/builtin)` text — those
 * scope names are stale (the rename to `org/workspace/user/connector` made
 * the message lie) and the `<scope>/<name>` shape it implied was never a
 * real input format. Tells the caller what `id` actually accepts.
 */
function unrecognizedIdMessage(id: string): string {
  return (
    `Skill id "${id}" is not a recognized form. Pass either ` +
    `(a) an absolute filesystem path returned by skills__list — typically under ` +
    `/data/skills, /data/workspaces/<wsId>/skills, or /data/users/<userId>/skills — ` +
    `or (b) a skill:// URI from a connector (e.g. skill://collateral/main).`
  );
}

/**
 * Assemble the on-write manifest for a create from the flat LLM-facing input,
 * defaulting the optional fields and stamping provenance (never author-supplied).
 */
function buildCreateManifest(
  manifest: SkillsCreateInput["manifest"],
  ctx: ReturnType<typeof getRequestContext>,
  createdBy: string | undefined,
  now: string,
): SkillManifest {
  const { name } = manifest;
  return {
    name,
    description: manifest.description,
    loadingStrategy: manifest.loadingStrategy ?? DEFAULT_LOADING_STRATEGY,
    priority: manifest.priority ?? DEFAULT_SKILL_PRIORITY,
    // Always active. `status` is not a create-time field — see
    // `CreateManifestFields`; `set_status` is the one door to the durable off
    // switch, and it is internal.
    status: "active",
    ...(manifest.toolAffinity && manifest.toolAffinity.length > 0
      ? { toolAffinity: manifest.toolAffinity }
      : {}),
    ...(manifest.triggers && manifest.triggers.length > 0 ? { triggers: manifest.triggers } : {}),
    ...(manifest.allowedTools && manifest.allowedTools.length > 0
      ? { allowedTools: manifest.allowedTools }
      : {}),
    provenance: {
      origin: ctx?.conversationId ? "chat" : "admin",
      ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
      ...(createdBy ? { createdBy } : {}),
      createdAt: now,
      updatedAt: now,
    },
  };
}

/** What a pasted `SKILL.md` contributes to a write. */
interface PastedFields {
  /** The body as it will be stored — the document below the frontmatter, if there was any. */
  body: string;
  fields: Partial<AbsorbedManifestFields>;
  /** On-disk field names taken from the document; absent when it carried none. */
  applied?: string[];
  /** Reported when the document names itself something other than the file being written. */
  declaredName?: string;
}

type PastedFrontmatter = { error: ToolErrorResult } | PastedFields;

/**
 * Read a pasted `SKILL.md` out of a write's body, or refuse it.
 *
 * The canonical skill artifact is a whole file, so a caller handing one over is
 * the ordinary case — the editor's most natural gesture is to paste one. Both
 * write paths therefore run the body through the runtime's own frontmatter
 * parser before anything is stored.
 *
 * Invalid frontmatter is a refusal, never a quiet fallback to prose. Storing it
 * would inject dead YAML into every prompt while the manifest silently kept
 * values the document contradicts, and the result reads healthy in every list
 * that shows it — which is precisely the failure this path exists to remove.
 */
/**
 * Is a pasted document's `priority` one a tool caller may write?
 *
 * Checked against the tool schema's own band rather than a restated 11/99, so
 * the two cannot drift apart. An absent priority is fine — the document simply
 * did not declare one, and the caller's value stands.
 */
function isToolWritablePriority(priority: number | undefined): boolean {
  return priority === undefined || Value.Check(SkillPriority, priority);
}

function absorbPastedFrontmatter(
  body: string,
  mode: "apply" | "ignore" | undefined,
): PastedFrontmatter {
  // `ignore` is the escape hatch for a body whose leading `---` is genuinely
  // prose — a skill *about* frontmatter, say. It is opt-in precisely because
  // the silent version of it is the bug.
  if (mode === "ignore") return { body, fields: {} };

  const absorbed = absorbFrontmatter(body);
  if (absorbed.kind === "absent") return { body, fields: {} };
  // A document validated against the ON-DISK contract can still declare what a
  // TOOL caller may not. `priority` is where the two bands differ: 0–10 is the
  // reserved core range, and a skill written into it renders raw in Layer 0
  // instead of inside `<context-skill>` containment. `skills__create` would
  // catch it downstream in `validateSkill`; `skills__update` calls nothing of
  // the sort, so the check belongs here — the one seam both writes cross.
  if (absorbed.kind === "applied" && !isToolWritablePriority(absorbed.fields.priority)) {
    return {
      error: errorResult(
        new Error(
          `metadata.nimblebrain.priority: ${absorbed.fields.priority} is outside the range a ` +
            "skill may be authored into. Use 11–99; 0–10 is reserved for the platform's own " +
            "core skills.",
        ),
      ),
    };
  }
  if (absorbed.kind === "invalid") {
    return {
      error: errorResult(
        new Error(
          "`body` opens with a `---` block that is not valid SKILL.md frontmatter — " +
            `${absorbed.errors.join("; ")}. Fix those fields, or keep the block as body text ` +
            '(`frontmatter: "ignore"`).',
        ),
      ),
    };
  }
  return {
    body: absorbed.body,
    fields: absorbed.fields,
    applied: absorbed.applied,
    declaredName: absorbed.declaredName,
  };
}

/**
 * How a written skill loads, said in a way a caller can act on. `on_request`
 * names the signals that would make it load without the model asking.
 */
function loadsNote(mechanism: SkillLoadingMechanism): string {
  return mechanism === "on_request"
    ? "on request — the model loads it from the catalog when the job needs it; the user can add tool-affinity or a trigger in Skills settings to load it without being asked"
    : mechanism;
}

/** How an auto-loading skill reaches the model, in the words a refusal uses. */
const AUTO_LOAD_REACH: Record<Exclude<SkillLoadingMechanism, "on_request">, string> = {
  always: "`loading-strategy: always`, every conversation in its scope",
  tool_affinity: "`tool-affinity`, before its tool's first call in any conversation",
  trigger: "`triggers`, whenever a message contains one",
};

function autoLoadReach(mechanism: SkillLoadingMechanism): string {
  return mechanism === "on_request" ? mechanism : AUTO_LOAD_REACH[mechanism];
}

/**
 * The trailing sentence that tells a caller their manifest was overridden by
 * the document they pasted. Silence here is half the original defect: a user
 * who pastes a file and gets a changed strategy, priority and description with
 * no acknowledgement has been surprised twice.
 */
function frontmatterNote(absorbed: PastedFields | null, name: string): string {
  if (!absorbed?.applied?.length) return "";
  const renamed =
    absorbed.declaredName && absorbed.declaredName !== name
      ? `; its own name (\`${absorbed.declaredName}\`) was not applied — the file is \`${name}\``
      : "";
  return ` — applied frontmatter from the pasted document: ${absorbed.applied.join(", ")}${renamed}`;
}

// Input shape for `skills__create`. Derived from the TypeBox schema in
// `./schemas/skills.ts`; the validator (validateToolInput) has already
// rejected anything that doesn't match before this runs, so the handler
// reads typed fields directly. `name` lives inside manifest (not at root)
// — same place as the on-disk frontmatter.
async function createSkill(
  runtime: Runtime,
  input: SkillsCreateInput,
  eventSink: EventSink,
): Promise<TypedToolResult<typeof SkillsWriteOutput>> {
  const { scope, manifest, body, frontmatter } = input;
  const { name } = manifest;
  assertValidName(name);

  // Resolve the target dir first so the permission check uses the
  // *destination* path. For workspace/user creates this binds the wsId
  // / userId to the current request context (you can only create inside
  // your own workspace / user dir), and the path-derived membership
  // check still applies.
  let dir: string;
  try {
    dir = scopeDir(runtime, scope);
  } catch (err) {
    return errorResult(err);
  }
  const target = join(dir, `${name}.md`);
  const permission = await checkPathAccess(runtime, target, scope, "write");
  if (!permission.allowed) {
    return permissionDenied(permission.reason ?? "Permission denied", {
      path: target,
      scope,
      role: currentRoleHint(runtime, scope),
    });
  }

  if (existsSync(target)) {
    return errorResult(new Error(`Skill "${name}" already exists in ${scope} scope`));
  }

  // After the permission gate, matching `updateSkillHandler`: a caller who may
  // not write here should hear that, not a schema complaint they could "fix"
  // and still be refused.
  const statusError = durableStatusError(manifest);
  if (statusError) return statusError;

  // A whole SKILL.md in `body` states its own manifest; that statement is more
  // deliberate than the caller's surrounding defaults, so it wins for the
  // fields it declares. `name` is the exception — the permission gate and the
  // existence check above already ran against the caller's path.
  const pasted = absorbPastedFrontmatter(body, frontmatter);
  if ("error" in pasted) return pasted.error;

  // Build the runtime manifest from the flat LLM-facing input and stamp
  // provenance (never author-supplied — see schema). The writer maps this to
  // the nested on-disk `metadata.nimblebrain.*` shape.
  const ctx = getRequestContext();
  const createdBy = runtime.getCurrentIdentity()?.id;
  const now = new Date().toISOString();
  const fullManifest: SkillManifest = {
    ...buildCreateManifest(manifest, ctx, createdBy, now),
    ...pasted.fields,
  };
  const autoLoad = autoLoadWriteRefusal(fullManifest, undefined);
  if (autoLoad) return autoLoad;

  const mechanism = resolveLoadingMechanism(fullManifest);

  const validation = validateSkill(name, fullManifest, pasted.body);
  if (!validation.valid) {
    return errorResult(new Error(`Validation failed — ${validation.errors.join("; ")}`));
  }
  const sizeError = bodySizeError(pasted.body);
  if (sizeError) return sizeError;

  // The writer canonically validates before touching disk and throws if the
  // manifest wouldn't load — surface that as a clean tool error, no file left
  // behind. (validateSkill above already covered name/priority/override; this
  // catches the on-disk schema shape, e.g. an empty description.)
  try {
    writeSkill(dir, name, fullManifest, pasted.body);
  } catch (err) {
    return errorResult(err instanceof Error ? err : new Error(String(err)));
  }
  await reloadBootSkills(runtime);
  eventSink.emit({
    type: "skill.created",
    data: { id: target, name, scope },
  });

  const out: SkillsWriteOutput = {
    id: target,
    name,
    scope,
    loadingStrategy: fullManifest.loadingStrategy,
    loading: { mechanism },
    ...(pasted.applied?.length ? { frontmatterApplied: pasted.applied } : {}),
  };
  return {
    content: textContent(
      `Created ${scope} skill "${name}" → ${target} (loads: ${loadsNote(mechanism)})${frontmatterNote(pasted, name)}`,
    ),
    structuredContent: out,
    isError: false,
  };
}

/**
 * Build a `Partial<SkillManifest>` from an update patch. An omitted field is
 * left out, so the writer keeps its current value. A `null` clears the field
 * (platform/AGENTS.md §1.3): a list becomes absent, which the writer leaves
 * out of the file, and `loadingStrategy` / `priority` take the default the
 * loader gives a skill that declares none. Those two are always written, so
 * their default is how "unset" is stored. `name` is not in the patch: it is
 * derived from the path.
 */
function buildUpdatePatch(
  patch: SkillsUpdateInput["manifest"],
): Partial<SkillManifest> | undefined {
  if (!patch) return undefined;
  const out: Partial<SkillManifest> = {};
  if (patch.description !== undefined) out.description = patch.description;
  if (patch.loadingStrategy !== undefined) {
    out.loadingStrategy = patch.loadingStrategy ?? DEFAULT_LOADING_STRATEGY;
  }
  if (patch.priority !== undefined) out.priority = patch.priority ?? DEFAULT_SKILL_PRIORITY;
  for (const key of ["toolAffinity", "triggers", "allowedTools"] as const) {
    if (patch[key] !== undefined) out[key] = patch[key] ?? undefined;
  }
  return out;
}

/**
 * Refuse a write that leaves a skill loading on its own unless the person made
 * it from the web shell.
 *
 * A skill that loads without the conversation's model choosing it (always-on,
 * tool-affinity or a trigger, per {@link resolveLoadingMechanism}) puts its body
 * in front of the model in later conversations: a user skill in every workspace
 * that user is in, a workspace skill for every member. Prose that reaches the
 * model that way is the person's to write, so a write from the agent (a chat
 * turn, a task run, an MCP client) that would leave the skill anything but
 * `on_request` is refused, whether it sets the signal (manifest, patch or pasted
 * frontmatter) or edits a skill that already has one. An on-request skill is
 * listed in the catalog, and the model chooses whether to load it.
 *
 * The verdict comes from the loader's own predicate, so a mechanism added to
 * `loading.ts` is covered here without a second list.
 *
 * `shellCall` is the signal: only the shell's REST door and an app view's
 * `/mcp` call set it, and a run's context never carries it, so the rule fails
 * closed for any door that does not. It is the same line app-only visibility
 * draws for `set_status`.
 *
 * `stored` (the live manifest, absent on create) picks the message: the agent
 * cannot make a skill load on its own, nor change one that already does. A new
 * always-on skill is a standing rule, so its message says how to hand one to
 * the user: this refusal is where a model that tried to write one learns it.
 */
function autoLoadWriteRefusal(
  resulting: LoadingSignals,
  stored: LoadingSignals | undefined,
): ToolErrorResult | null {
  const mechanism = resolveLoadingMechanism(resulting);
  if (mechanism === "on_request") return null;
  if (getRequestContext()?.shellCall) return null;
  const message =
    stored && resolveLoadingMechanism(stored) !== "on_request"
      ? `Not saved: this skill loads on its own (${autoLoadReach(resolveLoadingMechanism(stored))}), ` +
        "so changes to it are made by the user in Skills settings. Give the user the exact " +
        "change and ask them to make it there."
      : mechanism === "always"
        ? `Not saved: a skill that is always on (${autoLoadReach(mechanism)}) is a standing rule, ` +
          "and only the user adds one, in Skills settings. Draft its exact text for the user, " +
          "fitted to the always-on skills already in your context, and point them to Skills " +
          "settings to add it. A fact to remember goes to a memory app instead, when the " +
          "workspace has one."
        : `Not saved: this skill would load on its own (${autoLoadReach(mechanism)}), ` +
          "and only the user sets that, in Skills settings. Save it without `loading-strategy: always`, " +
          "`tool-affinity` or `triggers` (the catalog lists it and you load it when the job needs it), " +
          "then give the user the trigger or tool-affinity you would use and ask them to add it there.";
  return {
    content: textContent(message),
    structuredContent: { error: message, code: "auto_load_set_by_user" },
    isError: true,
  };
}

// Input shape for `skills__update`. `manifest` is a partial of the
// create-shape — every field optional. Derived from the TypeBox schema
// in `./schemas/skills.ts`; the validator has already enforced shape.
/**
 * Refuse a `manifest.status` from a model-facing tool.
 *
 * `set_status` is the one door to the durable off switch and it is internal.
 * Both create and update drop the field from their schemas, but the validator
 * lets unknown keys through, so ignoring one would report a disable that never
 * happened — the silent no-op this whole change exists to remove.
 */
function durableStatusError(manifest: unknown): ToolErrorResult | null {
  if ((manifest as { status?: unknown } | undefined)?.status === undefined) return null;
  return errorResult(
    new Error(
      "`manifest.status` is not settable here. Turning a skill off durably affects every " +
        "conversation in every workspace, so the user does it in Skills settings. To stop " +
        "using a skill for this conversation, call `skills__deactivate`.",
    ),
  );
}

/**
 * Refuse a body whose intent isn't stated. Defaulting either way is a silent
 * data hazard: `replace` destroys the rest of the skill when the caller meant
 * to add a rule (the incident this guard exists for), and `append` duplicates
 * the whole body when the caller sent a full rewrite. An error costs one
 * retry; both defaults cost content.
 */
function bodyModeError(body: string | undefined, bodyMode: unknown): ToolErrorResult | null {
  if (body === undefined) return null;
  if (bodyMode === "append" || bodyMode === "replace") return null;
  return errorResult(
    new Error(
      "`body_mode` is required when `body` is given: " +
        '"append" to add this text to the skill, "replace" to overwrite the whole body. ' +
        "Use `append` when adding a rule — `replace` discards everything not in `body`.",
    ),
  );
}

/**
 * Refuse a body the platform would not deliver whole.
 *
 * A body past `MAX_SKILL_BODY_CHARS` is cut from the end when it loads, so
 * accepting one is accepting a silent loss, and the rules an author adds last
 * are the ones dropped. A body already over the limit may still be saved when
 * the save does not grow it: the editor sends the whole body on every save, so
 * refusing those would stop an owner fixing one rule, or changing a trigger,
 * until they had first cut the skill below the limit.
 */
function bodySizeError(next: string, current?: string): ToolErrorResult | null {
  const size = skillBodyChars(next);
  if (size <= MAX_SKILL_BODY_CHARS) return null;
  if (current !== undefined && size <= skillBodyChars(current)) return null;
  return errorResult(
    new Error(
      `Not saved: the skill body would be ${size} characters. A skill is delivered up to ` +
        `${MAX_SKILL_BODY_CHARS} characters and anything past that is cut from the end when it ` +
        "loads. Edit the section the rule belongs in rather than appending, or split the skill " +
        "into two. Do not summarise the rest of the skill to make room.",
    ),
  );
}

/**
 * An update's body, ready to write: the pasted document absorbed, then the body
 * the write would leave checked against the size rule. `nextBody` is undefined
 * when the update sends no body (a manifest-only patch or a status change),
 * which is never refused on size.
 */
function prepareUpdateBody(
  dir: string,
  name: string,
  body: string | undefined,
  mode: SkillBodyMode,
  frontmatter: "apply" | "ignore" | undefined,
): { error: ToolErrorResult } | { pasted: PastedFields | null; nextBody: string | undefined } {
  const absorbed = absorbForUpdate(body, mode, frontmatter);
  if ("error" in absorbed) return absorbed;
  const sentBody = absorbed.pasted ? absorbed.pasted.body : body;
  if (sentBody === undefined) return { pasted: absorbed.pasted, nextBody: undefined };
  const currentBody = readSkill(dir, name)?.body ?? "";
  const nextBody = mergeSkillBody(currentBody, sentBody, mode);
  const error = bodySizeError(nextBody, currentBody);
  return error ? { error } : { pasted: absorbed.pasted, nextBody };
}

/** What a save that leaves the body over the limit owes the author: how far over it is. */
function overLimitNote(body: string | undefined): string {
  if (body === undefined) return "";
  const over = skillBodyChars(body) - MAX_SKILL_BODY_CHARS;
  return over > 0
    ? ` It is still ${over} characters over the ${MAX_SKILL_BODY_CHARS}-character limit, so its last sections are cut when it loads.`
    : "";
}

/**
 * Refuse a path that points into `_versions/` rather than at a live skill.
 * Mutating a snapshot would snapshot a snapshot, and the loader skips that
 * subtree, so the result would be unreachable by every reader.
 */
function snapshotPathError(id: string): ToolErrorResult | null {
  if (!isSnapshotPath(id)) return null;
  return errorResult(
    new Error(
      `"${id}" is a stored snapshot, not a live skill. Pass the live path and use ` +
        "`version` (skills__read) or skills__restore to work with history.",
    ),
  );
}

/**
 * Every refusal `skills__update` owes before it touches disk.
 *
 * Grouped because they share one placement rule: each must run AFTER the
 * permission gate — answering "body_mode is required" to a caller who may not
 * write at all is a fix that gets them nowhere — and BEFORE the version
 * snapshot, so a call that writes nothing leaves no duplicate behind in
 * `skills__history`.
 */
function updatePreWriteRefusal(
  body: string | undefined,
  bodyMode: unknown,
  patch: unknown,
  allowStatus: boolean,
): ToolErrorResult | null {
  const modeError = bodyModeError(body, bodyMode);
  if (modeError) return modeError;
  // `set_status` is the one door to the durable off switch, and only it passes
  // `allowStatus`.
  if (allowStatus) return null;
  return durableStatusError(patch);
}

/**
 * The pasted document a body-replacing update carries, if any.
 *
 * A replaced body may be a whole SKILL.md — the editor is a full-document
 * textarea, so pasting one there is the natural gesture. An APPENDED body is a
 * fragment being added to a document that already has a manifest, so a leading
 * `---` in it is prose and stays prose: reading it as a header would let a
 * snippet silently re-declare the skill it was appended to.
 */
function absorbForUpdate(
  body: string | undefined,
  mode: SkillBodyMode,
  frontmatter: "apply" | "ignore" | undefined,
): { error: ToolErrorResult } | { pasted: PastedFields | null } {
  if (body === undefined || mode === "append") return { pasted: null };
  const absorbed = absorbPastedFrontmatter(body, frontmatter);
  return "error" in absorbed ? absorbed : { pasted: absorbed };
}

/**
 * An update's body ({@link prepareUpdateBody}), then the auto-load rule
 * ({@link autoLoadWriteRefusal}) against the manifest the skill would have
 * after the write: the stored one, overlaid by the patch, overlaid by the
 * pasted document (the same merge the write does). `set_status` passes
 * `allowStatus` and is exempt: it is app-only and changes only `status`.
 */
function prepareUpdateWrite(
  dir: string,
  name: string,
  input: SkillsUpdateInput,
  mode: SkillBodyMode,
  allowStatus: boolean,
): ReturnType<typeof prepareUpdateBody> {
  const prepared = prepareUpdateBody(dir, name, input.body, mode, input.frontmatter);
  if ("error" in prepared || allowStatus) return prepared;
  const stored = readSkill(dir, name)?.manifest;
  const resulting: LoadingSignals = {
    ...stored,
    ...buildUpdatePatch(input.manifest),
    ...(prepared.pasted?.fields ?? {}),
  };
  const refusal = autoLoadWriteRefusal(resulting, stored);
  return refusal ? { error: refusal } : prepared;
}

/**
 * `skills__update`'s input, plus the `manifest.status` that only `set_status`
 * passes (and only with `opts.allowStatus`).
 */
type UpdateSkillArgs = SkillsUpdateInput & {
  manifest?: { status?: SkillsSetStatusInput["status"] };
};

async function updateSkillHandler(
  runtime: Runtime,
  input: UpdateSkillArgs,
  eventSink: EventSink,
  authoringGuidePath: string,
  /**
   * Let this call write `manifest.status`. ONLY `set_status` passes it — that
   * tool is app-only, so the door stays shut to the model. Without the flag a
   * `status` in the patch is refused rather than dropped: the schema does not
   * declare the field, but the validator lets unknown keys through, so
   * ignoring it would report a successful disable that never happened.
   */
  opts: { allowStatus?: boolean } = {},
): Promise<TypedToolResult<typeof SkillsWriteOutput>> {
  const { id, manifest: patch, body, body_mode: bodyMode } = input;

  // Same gate the history/restore pair runs: scope, existence-before-permission,
  // write authority, and the symlink-boundary check that stops a link from
  // making `snapshotSkillVersion`'s copy read outside the tier.
  const gate = await gateSkillPath(runtime, id ?? "", authoringGuidePath, "write");
  if ("error" in gate) return gate.error;
  const scope = gate.scope;

  const dir = dirname(id);
  const name = (id.split("/").pop() ?? "").replace(/\.md$/, "");
  if (!name) return errorResult(new Error(`Cannot derive skill name from path "${id}"`));

  const refusal = updatePreWriteRefusal(body, bodyMode, patch, opts.allowStatus === true);
  if (refusal) return refusal;

  const effectiveMode = bodyMode ?? "replace";
  // The body is sized, and the auto-load rule checked, before the snapshot, so
  // a refused update leaves neither a changed file nor a history entry.
  const prepared = prepareUpdateWrite(dir, name, input, effectiveMode, opts.allowStatus === true);
  if ("error" in prepared) return prepared.error;
  const { pasted, nextBody } = prepared;

  snapshotSkillVersion(id);

  // `buildUpdatePatch` drops `status` by construction, so the only way it
  // reaches the writer is this explicit re-add on the allowed path.
  const status = patch?.status;
  const partial = {
    ...buildUpdatePatch(patch),
    // The pasted document is the more deliberate statement, so it wins over
    // the patch for every field it declares.
    ...(pasted?.fields ?? {}),
    ...(opts.allowStatus && status !== undefined ? { status } : {}),
  };
  // Merged result is canonically validated by the writer before write; a patch
  // that would make the skill unloadable fails cleanly, leaving the file as-is.
  try {
    updateSkill(dir, name, partial, pasted ? pasted.body : body, effectiveMode);
  } catch (err) {
    return errorResult(err instanceof Error ? err : new Error(String(err)));
  }
  await reloadBootSkills(runtime);

  eventSink.emit({ type: "skill.updated", data: { id, name, scope } });
  const out = describeWrittenSkill(id, name, scope, dir, pasted);
  // The same verdict create states. An update can move a skill into or out of
  // reach of every loader path, so the answer is owed on both writes.
  const loads = out.loading ? ` (loads: ${loadsNote(out.loading.mechanism)})` : "";
  return {
    content: textContent(
      `Updated ${scope} skill "${name}"${loads}${frontmatterNote(pasted, name)}${overLimitNote(nextBody)}`,
    ),
    structuredContent: out,
    isError: false,
  };
}

/**
 * The write result for a skill that now exists on disk.
 *
 * Read back rather than derived from the patch: the loading verdict has to
 * describe the merged file, and a patch only names the fields it changed. A
 * read that fails leaves the verdict absent rather than guessed — the write
 * itself already succeeded, so this is reporting, not control flow.
 */
function describeWrittenSkill(
  id: string,
  name: string,
  scope: string,
  dir: string,
  pasted: PastedFields | null,
): SkillsWriteOutput {
  const written = readSkill(dir, name);
  const mechanism = written ? resolveLoadingMechanism(written.manifest) : undefined;
  const loading: SkillLoading | undefined = mechanism ? { mechanism } : undefined;
  return {
    id,
    name,
    scope,
    ...(written ? { loadingStrategy: written.manifest.loadingStrategy } : {}),
    ...(loading ? { loading } : {}),
    ...(pasted?.applied?.length ? { frontmatterApplied: pasted.applied } : {}),
  };
}

/**
 * Shared gate for the history/restore pair: resolve scope, prove the file
 * exists, check permission, and refuse a symlink that escapes the tier.
 * Identical to the front half of `updateSkillHandler` — snapshots are the
 * skill's own content, so reaching them must cost exactly what reaching the
 * live file costs.
 */
async function gateSkillPath(
  runtime: Runtime,
  id: string,
  authoringGuidePath: string,
  access: "read" | "write",
): Promise<{ scope: WritableScope } | { error: ToolErrorResult }> {
  if (!id) return { error: errorResult(new Error("`id` is required")) };
  const snapErr = snapshotPathError(id);
  if (snapErr) return { error: snapErr };
  if (id.startsWith(SKILL_URI_PREFIX)) return { error: connectorNotMutable() };
  if (access === "write" && isManagedSkillPath(runtime.getWorkDir(), id)) {
    return { error: managedNotMutable(id) };
  }
  const scope = scopeOfPath(runtime, id, authoringGuidePath);
  if (scope === "provided") return { error: connectorNotMutable() };
  if (!scope) return { error: errorResult(new Error(unrecognizedIdMessage(id))) };
  if (!existsSync(id)) {
    return {
      error: errorResult(
        new Error(
          `Skill not found at "${id}". The file may have been moved or deleted — ` +
            `call skills__list to get current paths.`,
        ),
      ),
    };
  }
  const permission = await checkPathAccess(runtime, id, scope, access);
  if (!permission.allowed) {
    return {
      error: permissionDenied(permission.reason ?? "Permission denied", {
        path: id,
        scope,
        role: currentRoleHint(runtime, scope),
      }),
    };
  }
  try {
    assertSymlinkBoundaryOrThrow(runtime, id, scope);
  } catch (err) {
    return { error: errorResult(err) };
  }
  return { scope };
}

async function historySkillHandler(
  runtime: Runtime,
  input: SkillsHistoryInput,
  authoringGuidePath: string,
): Promise<TypedToolResult<typeof SkillsHistoryOutput>> {
  const { id } = input;
  const gate = await gateSkillPath(runtime, id, authoringGuidePath, "read");
  if ("error" in gate) return gate.error;

  const versions = listSkillVersions(id);
  const summary = versions.length
    ? `${versions.length} saved version(s) of "${id}":\n` +
      versions.map((v) => `  ${v.version}  (${v.savedAt}, ${v.bytes} bytes)`).join("\n")
    : `No saved versions of "${id}" yet — snapshots start at the first update or delete.`;
  return {
    content: textContent(summary),
    structuredContent: { id, versions },
    isError: false,
  };
}

async function restoreSkillHandler(
  runtime: Runtime,
  input: SkillsRestoreInput,
  eventSink: EventSink,
  authoringGuidePath: string,
): Promise<TypedToolResult<typeof SkillsRestoreOutput>> {
  const { id: path, version } = input;
  const gate = await gateSkillPath(runtime, path, authoringGuidePath, "write");
  if ("error" in gate) return gate.error;

  const raw = readSkillVersionRaw(path, version);
  if (raw === null) {
    return errorResult(
      new Error(
        `No version "${version}" for "${path}". Call skills__history to list available versions.`,
      ),
    );
  }
  const parsed = parseSkillContent(raw, path, { cap: false });
  if (!parsed) {
    return errorResult(new Error(`Snapshot "${version}" of "${path}" could not be parsed.`));
  }

  const dir = dirname(path);
  const name = (path.split("/").pop() ?? "").replace(/\.md$/, "");
  const autoLoad = autoLoadWriteRefusal(parsed.manifest, readSkill(dir, name)?.manifest);
  if (autoLoad) return autoLoad;

  // Snapshot the CURRENT file before overwriting it, so restoring to the
  // wrong version is itself recoverable — the property whose absence made
  // the original loss permanent.
  snapshotSkillVersion(path);

  // A restore recovers CONTENT, never the durable on/off state. A snapshot is
  // taken before every write, including the one that re-enables a skill — so
  // any skill toggled off and back on leaves a `status: disabled` snapshot
  // sitting in its history, and restoring it verbatim would hand the agent the
  // durable disable that `set_status` is internal to withhold. The live file's
  // status carries across untouched.
  const liveStatus = readSkill(dir, name)?.manifest.status;
  try {
    writeSkill(
      dir,
      name,
      { ...parsed.manifest, ...(liveStatus !== undefined ? { status: liveStatus } : {}) },
      parsed.body,
    );
  } catch (err) {
    return errorResult(err instanceof Error ? err : new Error(String(err)));
  }
  await reloadBootSkills(runtime);

  eventSink.emit({ type: "skill.updated", data: { id: path, name, scope: gate.scope } });
  return {
    content: textContent(
      `Restored ${gate.scope} skill "${name}" from version ${version}.${overLimitNote(parsed.body)}`,
    ),
    structuredContent: { id: path, name, scope: gate.scope, version },
    isError: false,
  };
}

/**
 * `skills__copy`: an editable personal skill from one the caller can read. The
 * original is read through the same gates `skills__read` runs; the copy is
 * written as `skills__create` writes a user-scope skill, so it obeys the same
 * auto-load rule. It carries the original's manifest and body and an `import`
 * provenance naming where it came from, so nothing marks it as a plugin's.
 */
async function copySkillHandler(
  runtime: Runtime,
  input: SkillsCopyInput,
  eventSink: EventSink,
  authoringGuidePath: string,
): Promise<TypedToolResult<typeof SkillsCopyOutput>> {
  const { id } = input;
  if (!id || id.startsWith(SKILL_URI_PREFIX)) {
    return errorResult(new Error("`id` must be a skill's filesystem path from skills__list."));
  }
  const gate = await gateCopySource(runtime, id, authoringGuidePath);
  if (gate) return gate;
  const original = parseSkillFile(id);
  if (!original) return errorResult(new Error(`Skill at "${id}" could not be parsed`));

  const name = input.name ?? (id.split("/").pop() ?? "").replace(/\.md$/, "");
  assertValidName(name);
  let dir: string;
  try {
    dir = scopeDir(runtime, "user");
  } catch (err) {
    return errorResult(err);
  }
  const target = join(dir, `${name}.md`);
  const permission = await checkPathAccess(runtime, target, "user", "write");
  if (!permission.allowed) {
    return permissionDenied(permission.reason ?? "Permission denied", {
      path: target,
      scope: "user",
    });
  }
  if (existsSync(target)) {
    return errorResult(
      new Error(`You already have a skill named "${name}". Pass another \`name\` for the copy.`),
    );
  }

  const now = new Date().toISOString();
  const createdBy = runtime.getCurrentIdentity()?.id;
  const { scope: _scope, provenance: _provenance, ...rest } = original.manifest;
  const manifest: SkillManifest = {
    ...rest,
    name,
    status: "active",
    provenance: {
      origin: "import",
      source: id,
      createdAt: now,
      updatedAt: now,
      ...(createdBy ? { createdBy } : {}),
    },
  };
  const autoLoad = autoLoadWriteRefusal(manifest, undefined);
  if (autoLoad) return autoLoad;
  try {
    writeSkill(dir, name, manifest, original.body);
  } catch (err) {
    return errorResult(err instanceof Error ? err : new Error(String(err)));
  }
  await reloadBootSkills(runtime);
  eventSink.emit({ type: "skill.created", data: { id: target, name, scope: "user" } });
  return {
    content: textContent(
      `Copied "${original.manifest.name}" to your own skill "${name}" → ${target}. Edit the copy; ` +
        "it does not receive the original's updates.",
    ),
    structuredContent: { id: target, name, scope: "user", copiedFrom: id },
    isError: false,
  };
}

/** The read gates a copy's original passes, or the error that stops it. */
async function gateCopySource(
  runtime: Runtime,
  id: string,
  authoringGuidePath: string,
): Promise<ToolErrorResult | null> {
  const snapErr = snapshotPathError(id);
  if (snapErr) return snapErr;
  const scope = scopeOfPath(runtime, id, authoringGuidePath);
  if (!scope) return errorResult(new Error(unrecognizedIdMessage(id)));
  if (!existsSync(id)) {
    return errorResult(
      new Error(`Skill not found at "${id}". Call skills__list to get current paths.`),
    );
  }
  const permission = await checkPathAccess(runtime, id, scope, "read");
  if (!permission.allowed) {
    return permissionDenied(permission.reason ?? "Permission denied", { path: id, scope });
  }
  try {
    realPathInSkillDirOrThrow(runtime, id, authoringGuidePath);
    assertSymlinkBoundaryOrThrow(runtime, id, scope);
  } catch (err) {
    return errorResult(err);
  }
  return null;
}

async function deleteSkillHandler(
  runtime: Runtime,
  input: SkillsDeleteInput,
  eventSink: EventSink,
  authoringGuidePath: string,
): Promise<TypedToolResult<typeof SkillsDeleteOutput>> {
  const { id } = input;

  // The same gate update / history / restore run. Delete is the last
  // destructive path that carried its own copy, which is why it was also the
  // last one that would accept a `_versions/` path — deleting a snapshot and
  // leaving a nested `_versions/_versions/` no reader can see.
  const gate = await gateSkillPath(runtime, id, authoringGuidePath, "write");
  if ("error" in gate) return gate.error;
  const scope = gate.scope;

  const dir = dirname(id);
  const name = (id.split("/").pop() ?? "").replace(/\.md$/, "");
  if (!name) return errorResult(new Error(`Cannot derive skill name from path "${id}"`));

  // A user skill's per-workspace offs key on its manifest name; read it before
  // the file goes, so a later skill of the same name starts on everywhere.
  const userId = scope === "user" ? runtime.getCurrentIdentity()?.id : undefined;
  const manifestName = userId ? (parseSkillFile(id)?.manifest.name ?? name) : name;

  snapshotSkillVersion(id);
  deleteSkill(dir, name);
  if (userId) await clearSkillOffs(runtime.getWorkDir(), userId, manifestName);
  await reloadBootSkills(runtime);

  eventSink.emit({ type: "skill.deleted", data: { id, name, scope } });
  return {
    content: textContent(`Deleted ${scope} skill "${name}" (snapshotted to _versions/)`),
    structuredContent: { id, name, scope },
    isError: false,
  };
}

/**
 * Turn one of the caller's own skills on or off in the request's workspace
 * (ADR-0072). Writes the person's own record, never the skill file and never
 * the workspace's partition, so no other member or workspace is touched.
 *
 * The off list is read where user-tier skills are collected for a run
 * (`Runtime.loadConversationSkills`), so the change reaches the catalog, the
 * trigger matcher and bound delivery from the next turn, and moves the catalog's
 * bytes once, as an authoring edit does (ADR-0015, ADR-0018).
 */
async function setHereHandler(
  runtime: Runtime,
  input: SkillsSetHereInput,
  authoringGuidePath: string,
): Promise<TypedToolResult<typeof SkillsSetHereOutput>> {
  const { id, on } = input;
  const wsId = runtime.requireWorkspaceId();
  const userId = runtime.getCurrentIdentity()?.id;
  if (!userId) return errorResult(new Error("Turning a skill on or off needs a signed-in person"));

  const gate = await gateSkillPath(runtime, id, authoringGuidePath, "write");
  if ("error" in gate) return gate.error;
  if (gate.scope !== "user") {
    return errorResult(
      new Error(
        `Only your own (user-scope) skills are turned on or off per workspace; "${id}" is a ` +
          `${gate.scope} skill, which its owner changes in that skill's settings.`,
      ),
    );
  }
  const name = parseSkillFile(id)?.manifest.name;
  if (!name) return errorResult(new Error(`Skill at "${id}" could not be parsed`));

  await setSkillOnIn(runtime.getWorkDir(), userId, wsId, name, on);
  return {
    content: textContent(
      on
        ? `Your skill "${name}" applies in this workspace again from the next turn.`
        : `Your skill "${name}" is off in this workspace from the next turn. It still applies in ` +
            `your other workspaces, and other members are unaffected.`,
    ),
    structuredContent: { id, name, workspaceId: wsId, onHere: on },
    isError: false,
  };
}

/**
 * Mute or un-mute a skill FOR THE CURRENT CONVERSATION.
 *
 * It does not write `status:` to the skill file, which is shared by every
 * conversation that loads it — for a user-scope skill, across every workspace
 * that user touches. Writing it would let one chat's "not right now" silently
 * reconfigure all the others, with no signal to any of them.
 *
 * The two intents are genuinely different, and only one
 * of them is the agent's: "don't use this for the task at hand" is per
 * conversation, while "retire this skill" is a durable decision a human makes
 * in settings, where they can see the blast radius. Turning a skill off
 * permanently is not reachable from here at all.
 *
 * Resolution is by NAME, not path: a mute is conversation state, so it never
 * touches the file and needs none of the path gates `update` runs. The name is
 * validated against what this workspace can actually activate, so a typo is an
 * error rather than a silent no-op the model reads as success.
 */
async function setStatusHandler(
  runtime: Runtime,
  input: SkillsActivateInput,
  status: "active" | "disabled",
): Promise<TypedToolResult<typeof SkillsActivationOutput>> {
  const name = input.id;
  if (!name) return errorResult(new Error("`id` is required — the skill name from `skills__list`"));

  const { wsId, userId } = resolveCallContext(runtime);
  // A mute takes effect through a `_meta` marker the ENGINE turns into a
  // conversation event. Called outside a run — over REST, say — the marker is
  // dropped and the call would report success while changing nothing. Refuse
  // instead: a steering control that silently does nothing is how the bug this
  // replaces stayed invisible for so long.
  if (!wsId || !getRequestContext()?.conversationId) {
    return errorResult(
      new Error(
        "Muting a skill is conversation state, so it only works inside a chat. " +
          "To change a skill's stored status, use Skills settings.",
      ),
    );
  }
  // The mutable set is everything that can COMPOSE into this conversation, not
  // just what can be activated on demand. `listActivatableSkills` is the
  // catalog — `dynamic` skills plus connector guidance — and excludes
  // `always` skills by construction, since you never activate one. Those are
  // exactly the skills a user most wants muted (the always-on voice skill is
  // the motivating case), so validating against the catalog alone rejected the
  // main use with a confusing "unknown skill".
  // The same union composition filters — see `Runtime.suppressibleSkillNames`.
  // Anything narrower rejects a name the model legitimately read from the
  // catalog; anything wider accepts one the filter will not act on.
  const known = await runtime.suppressibleSkillNames(wsId, userId);
  // A path still reaches here from habit (`update`/`delete` take one), so fall
  // back to its basename. A connector-published skill has no path, which is why
  // the schema now asks for a name rather than relying on this.
  const resolved = known.has(name) ? name : (name.split("/").pop() ?? name).replace(/\.md$/, "");
  if (!known.has(resolved)) {
    return errorResult(
      new Error(
        `Unknown skill "${name}". Valid names in this workspace: ${[...known].sort().join(", ") || "(none)"}.`,
      ),
    );
  }

  const suppressed = status === "disabled";
  return {
    content: textContent(
      suppressed
        ? `Muted "${resolved}" for this conversation. It stops composing from the next turn. ` +
            `Other conversations and workspaces are unaffected; to turn it off everywhere, the user ` +
            `does that in Skills settings.`
        : `Un-muted "${resolved}" for this conversation. It composes again from the next turn.`,
    ),
    structuredContent: { name: resolved, suppressed, scope: "conversation" },
    _meta: { [SKILL_SUPPRESSION_META_KEY]: { skillName: resolved, suppressed } },
    isError: false,
  };
}

function extractUserIdFromPath(path: string, workDir: string): string | null {
  const real = resolve(path);
  const usersDir = `${resolve(workDir, "users")}/`;
  if (!real.startsWith(usersDir)) return null;
  const tail = real.slice(usersDir.length);
  const slash = tail.indexOf("/");
  return slash > 0 ? tail.slice(0, slash) : null;
}

function extractWsIdFromPath(path: string, workDir: string): string | null {
  const real = resolve(path);
  const wsRoot = `${resolve(workDir, "workspaces")}/`;
  if (!real.startsWith(wsRoot)) return null;
  const tail = real.slice(wsRoot.length);
  const slash = tail.indexOf("/");
  return slash > 0 ? tail.slice(0, slash) : null;
}
